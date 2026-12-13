import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { CaptureManifest } from '@dejaview/core';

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
  /**
   * The built Storybook folder (storybook-static) to upload, so Dejaview
   * hosts this exact version at a link of its own. Only the first shard uploads it.
   */
  storybookDir?: string;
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

  async function uploadStorybook(dir: string): Promise<void> {
    const files = await storybookFiles(dir);
    const body = { files: files.map(({ path, hash }) => ({ path, hash })) };
    const { hosted, uploads } = await call<{ hosted: boolean; uploads: { hash: string; url: string }[] }>('POST', `/builds/${build.id}/storybook/missing`, body);
    if (hosted) return;
    const pathByHash = new Map(files.map((f) => [f.hash, f.file]));
    log(`Uploading Storybook: ${uploads.length} new files (${pathByHash.size - uploads.length} already stored)`);
    const todo = [...uploads];
    await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 16, todo.length) }, async () => {
      for (let item = todo.shift(); item; item = todo.shift()) {
        const data = await readFile(pathByHash.get(item.hash)!);
        const res = await doFetch(item.url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: data });
        if (!res.ok) throw new ApiError(res.status, `Upload of Storybook file ${item.hash} failed (${res.status})`);
      }
    }));
    await call('POST', `/builds/${build.id}/storybook`, body);
    log(`Storybook: ${api}/storybook/${build.id}`);
  }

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
      ...(s.a11y ? { a11y: s.a11y } : {}), ...(s.errors ? { errors: s.errors } : {}),
    })),
  });
  if (options.storybookDir && shard.index === 1) {
    // The screenshots matter more: a failed Storybook upload is a warning, not a failed build.
    try {
      await uploadStorybook(options.storybookDir);
    } catch (err) {
      log(`Warning: could not upload the Storybook, so this build has no hosted Storybook: ${(err as Error).message}`);
    }
  }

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
  if (counts?.a11yNew) log(`Accessibility: ${counts.a11yNew} new ${counts.a11yNew === 1 ? 'problem' : 'problems'} (${counts.a11yWarnings ?? 0} warnings, ${counts.a11yPending ?? 0} to review)`);
  if (counts?.errorsNew) log(`Story errors: ${counts.errorsNew} new ${counts.errorsNew === 1 ? 'error' : 'errors'} (${counts.errorsWarnings ?? 0} warnings, ${counts.errorsPending ?? 0} to review)`);
  return { ...current, counts, reviewUrl: `${api}/builds/${build.id}` };
}

export interface Outcome {
  /** True when CI should pass. */
  ok: boolean;
  /** One line for people, with what to do next. */
  message: string;
  /** New accessibility problems and story errors that are only warnings, in one line. */
  warning?: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const list = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '');
/** "2 visual changes, 1 accessibility problem and 1 story error", leaving out what is zero. */
const changes = (visual: number, a11y = 0, errors = 0) => list([
  visual || (!a11y && !errors) ? plural(visual, 'visual change') : '',
  a11y ? plural(a11y, 'accessibility problem') : '',
  errors ? plural(errors, 'story error') : '',
].filter(Boolean));

/** Whether a finished build should pass or fail CI with --fail-on-changes. */
export function outcomeFor(build: Pick<BuildSummary, 'status' | 'counts' | 'reviewUrl'>): Outcome {
  const c = build.counts ?? {};
  const review = build.reviewUrl ? ` Review: ${build.reviewUrl}` : '';
  const warned = list([
    c.a11yWarnings ? plural(c.a11yWarnings, 'new accessibility problem') : '',
    c.errorsWarnings ? plural(c.errorsWarnings, 'new story error') : '',
  ].filter(Boolean));
  const warning = warned ? `${warned}.${review}` : undefined;
  const withWarning = (o: Outcome): Outcome => (warning ? { ...o, warning } : o);
  switch (build.status) {
    case 'passed':
      return withWarning({ ok: true, message: 'No visual changes.' });
    case 'approved':
      return withWarning({ ok: true, message: `All ${changes((c.changed ?? 0) + (c.new ?? 0), c.a11yAccepted ?? 0, c.errorsAccepted ?? 0)} are approved.` });
    case 'changes':
      return withWarning({ ok: false, message: `${changes(c.pending ?? 0, c.a11yPending ?? 0, c.errorsPending ?? 0)} to review.${review} After you approve them, re-run this job.` });
    case 'rejected':
      return withWarning({ ok: false, message: `${changes(c.rejected ?? 0, c.a11yRejected ?? 0, c.errorsRejected ?? 0)} rejected.${review} Fix the code and push again.` });
    case 'failed':
      return { ok: false, message: `Dejaview could not process the build.${review}` };
    case 'superseded':
      return { ok: false, message: `A newer build of this branch replaced this one. Check the newest build.${review}` };
    default:
      return { ok: false, message: `The build did not finish in time (status: ${build.status}).${review}` };
  }
}

/** Every file of a built Storybook folder, with its path inside the folder and its SHA-256. */
export async function storybookFiles(dir: string): Promise<{ path: string; file: string; hash: string }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => {
    throw new Error(`No Storybook folder at ${dir}`);
  });
  const files = await Promise.all(entries.filter((e) => e.isFile()).map(async (e) => {
    const file = join(e.parentPath, e.name);
    return { path: relative(dir, file).split(sep).join('/'), file, hash: createHash('sha256').update(await readFile(file)).digest('hex') };
  }));
  if (!files.some((f) => f.path === 'index.html') || !files.some((f) => f.path === 'iframe.html')) {
    throw new Error(`${dir} is not a built Storybook: it needs index.html and iframe.html. Build it with storybook build.`);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
