import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptureManifest } from '@snapwise/core';

export interface UploadOptions {
  dir: string;
  apiUrl: string;
  token: string;
  buildKey: string;
  commitSha: string;
  branch: string;
  prNumber?: number;
  ancestors: string[];
  shard?: { index: number; total: number };
  storybookUrl?: string;
  /** Wait for the diff job and return the final status. */
  wait?: boolean;
  waitTimeoutMs?: number;
  concurrency?: number;
  log?: (msg: string) => void;
  fetchFn?: typeof fetch;
}

export interface BuildSummary {
  id: string;
  number: number;
  status: string;
  counts?: Record<string, number>;
  reviewUrl?: string;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function upload(options: UploadOptions): Promise<BuildSummary> {
  const log = options.log ?? (() => undefined);
  const rawFetch = options.fetchFn ?? fetch;
  /** fetch, but a network failure says which address failed and why. */
  const doFetch = async (url: string, init: RequestInit, hint = ''): Promise<Response> => {
    try {
      return await rawFetch(url, init);
    } catch (err) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const reason = cause?.code ?? cause?.message ?? (err as Error).message;
      throw new Error(`Could not reach ${new URL(url).origin} (${reason}).${hint ? ` ${hint}` : ''}`);
    }
  };
  const api = options.apiUrl.replace(/\/+$/, '');
  const shard = options.shard ?? { index: 1, total: 1 };

  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await doFetch(`${api}/api/ci${path}`, {
      method,
      headers: { authorization: `Bearer ${options.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try { message = JSON.parse(text).error ?? text; } catch { /* keep text */ }
      throw new ApiError(res.status, `${method} ${path} failed (${res.status}): ${message}`);
    }
    return JSON.parse(text) as T;
  };

  const manifest = JSON.parse(await readFile(join(options.dir, 'manifest.json'), 'utf8')) as CaptureManifest;
  const { build } = await call<{ build: BuildSummary }>('POST', '/builds', {
    buildKey: options.buildKey,
    commitSha: options.commitSha,
    branch: options.branch,
    prNumber: options.prNumber ?? null,
    ancestors: options.ancestors,
    shardTotal: shard.total,
    storybookUrl: options.storybookUrl ?? null,
  });
  log(`Build #${build.number} (${build.id}), shard ${shard.index}/${shard.total}`);
  log(`Review: ${api}/builds/${build.id}`);

  const fileByHash = new Map(manifest.snapshots.map((s) => [s.hash, s.file]));
  const { uploads } = await call<{ uploads: { hash: string; url: string }[] }>('POST', `/builds/${build.id}/missing`, {
    hashes: [...fileByHash.keys()],
  });
  log(`Uploading ${uploads.length} new images (${fileByHash.size - uploads.length} already stored)`);
  const queue = [...uploads];
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 16, queue.length) }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const body = await readFile(join(options.dir, fileByHash.get(item.hash)!));
      const res = await doFetch(item.url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body },
        'This is where screenshots are uploaded. It must be reachable from here. '
        + 'With a self-hosted S3 store, set STORAGE_LINKS=proxy on the server, or make S3_PUBLIC_ENDPOINT reachable.');
      if (!res.ok) throw new ApiError(res.status, `Upload of ${item.hash} failed (${res.status})`);
    }
  }));

  await call('POST', `/builds/${build.id}/snapshots`, {
    shard: shard.index,
    snapshots: manifest.snapshots.map((s) => ({
      storyId: s.storyId, title: s.title, name: s.name, viewport: s.viewport,
      hash: s.hash, width: s.width, height: s.height, flaky: s.flaky,
    })),
  });
  let { build: current } = await call<{ build: BuildSummary }>('POST', `/builds/${build.id}/shards/${shard.index}/complete`);
  log(`Shard ${shard.index} complete; build is ${current.status}`);

  if (!options.wait) return current;
  const deadline = Date.now() + (options.waitTimeoutMs ?? 10 * 60_000);
  let counts: Record<string, number> | undefined;
  while (['uploading', 'diffing'].includes(current.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    ({ build: current, counts } = await call<{ build: BuildSummary; counts: Record<string, number> }>('GET', `/builds/${build.id}`));
  }
  if (!counts) ({ counts } = await call<{ counts: Record<string, number> }>('GET', `/builds/${build.id}`));
  log(`Build #${current.number}: ${current.status}` + (counts ? ` (${counts.changed} changed, ${counts.new} new, ${counts.removed} removed, ${counts.pending} to review)` : ''));
  return { ...current, counts, reviewUrl: `${api}/builds/${build.id}` };
}

export interface Outcome {
  /** True when CI should pass. */
  ok: boolean;
  /** One line for people, with what to do next. */
  message: string;
}

const changes = (n: number) => `${n} visual ${n === 1 ? 'change' : 'changes'}`;

/** Whether a finished build should pass or fail CI with --fail-on-changes. */
export function outcomeFor(build: Pick<BuildSummary, 'status' | 'counts' | 'reviewUrl'>): Outcome {
  const c = build.counts ?? {};
  const review = build.reviewUrl ? ` Review: ${build.reviewUrl}` : '';
  switch (build.status) {
    case 'passed':
      return { ok: true, message: 'No visual changes.' };
    case 'approved':
      return { ok: true, message: `All ${changes((c.changed ?? 0) + (c.new ?? 0))} are approved.` };
    case 'changes':
      return { ok: false, message: `${changes(c.pending ?? 0)} to review.${review} After you approve them, re-run this job.` };
    case 'rejected':
      return { ok: false, message: `${changes(c.rejected ?? 0)} rejected.${review} Fix the code and push again.` };
    case 'failed':
      return { ok: false, message: `Snapwise could not process the build.${review}` };
    default:
      return { ok: false, message: `The build did not finish in time (status: ${build.status}).${review}` };
  }
}
