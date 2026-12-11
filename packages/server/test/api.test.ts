import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { PNG } from 'pngjs';
import { sql, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { sha256, type CaptureManifest } from '@vt/core';
import { upload, ApiError } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, reviewDiffs, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { diff, image } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import { FsStorage, keys } from '../src/storage.ts';

const DB_URL = process.env.TEST_DATABASE_URL ?? 'postgres://vt:vt@127.0.0.1:5432/vt_test';

async function dbReachable(): Promise<boolean> {
  const client = postgres(DB_URL, { max: 1, connect_timeout: 2, onnotice: () => undefined });
  try { await client`select 1`; return true; } catch { return false; } finally { await client.end(); }
}

type Colour = [number, number, number];
const BLUE: Colour = [37, 99, 235];
const GREEN: Colour = [22, 163, 74];
const GREY: Colour = [107, 114, 128];
const PURPLE: Colour = [147, 51, 234];

function png(colour: Colour, w = 120, h = 40): Buffer {
  const img = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    const x = i % w;
    const inBox = x >= 10 && x < 90;
    img.data.set(inBox ? [...colour, 255] : [255, 255, 255, 255], i * 4);
  }
  return PNG.sync.write(img);
}

/** Write a capture folder like `vt capture` does, without a browser. */
async function makeCapture(dir: string, stories: Record<string, Colour>): Promise<string> {
  await mkdir(join(dir, 'images'), { recursive: true });
  const manifest: CaptureManifest = { version: 1, storybookUrl: 'test', capturedAt: new Date().toISOString(), snapshots: [] };
  for (const [storyId, colour] of Object.entries(stories)) {
    const data = png(colour);
    const file = `images/${storyId}__100x100.png`;
    await writeFile(join(dir, file), data);
    manifest.snapshots.push({ storyId, title: storyId.split('--')[0], name: storyId.split('--')[1], viewport: '100x100', hash: sha256(data), file, width: 120, height: 40, flaky: false });
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

const enabled = await dbReachable();

describe.skipIf(!enabled)('API with Postgres and local storage', () => {
  let work: string;
  let database: Database;
  let svc: Services;
  let queue: InlineQueue;
  let server: ServerType;
  let apiUrl: string;
  let token: string;
  let n = 0;

  const send = async (stories: Record<string, Colour>, opts: { commit: string; branch?: string; pr?: number; ancestors?: string[]; shard?: { index: number; total: number }; buildKey?: string }) => {
    const dir = await makeCapture(join(work, `cap-${++n}`), stories);
    const result = await upload({
      dir, apiUrl, token, commitSha: opts.commit, branch: opts.branch ?? 'main', prNumber: opts.pr,
      ancestors: opts.ancestors ?? [], buildKey: opts.buildKey ?? `key-${n}`, shard: opts.shard,
    });
    await queue.idle();
    return result;
  };
  const statusOf = async (id: string) => (await fetch(`${apiUrl}/api/ci/builds/${id}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json())) as {
    build: { status: string; baseBuildId: string | null; number: number }; counts: Record<string, number>;
  };
  const diffsOf = (buildId: string) => svc.db.select().from(diff).where(eq(diff.buildId, buildId));

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'vt-api-'));
    const reset = postgres(DB_URL, { max: 1, onnotice: () => undefined });
    await reset`drop schema if exists public cascade`;
    await reset`drop schema if exists drizzle cascade`;
    await reset`create schema public`;
    await reset.end();
    await runMigrations(DB_URL);
    database = connect(DB_URL);

    let handler: (req: Request) => Response | Promise<Response> = () => new Response('starting', { status: 503 });
    server = serve({ fetch: (req) => handler(req), port: 0 });
    await new Promise((ok) => server.once('listening', ok));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    svc = { db: database.db, storage: new FsStorage(join(work, 'storage'), apiUrl, 'test-secret'), queue: { enqueueDiff: async () => undefined } };
    queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    handler = createApp(svc).fetch;
  });

  beforeEach(async () => {
    await svc.db.execute(sql`truncate project, image restart identity cascade`);
    ({ token } = await createProject(svc.db, { name: 'web', repo: 'acme/web', defaultBranch: 'main' }));
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('rejects requests without a valid token', async () => {
    const res = await fetch(`${apiUrl}/api/ci/builds`, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('accepts the first main build as the baseline', async () => {
    const b = await send({ 'button--primary': BLUE, 'button--secondary': GREY }, { commit: 'aaa0001' });
    const { build, counts } = await statusOf(b.id);
    expect(build.status).toBe('passed');
    expect(build.number).toBe(1);
    expect(counts).toMatchObject({ snapshots: 2, new: 2, pending: 0 });
  });

  it('finds changed, new and removed stories on a PR and waits for review', async () => {
    await send({ 'button--primary': BLUE, 'button--secondary': GREY, 'legacy--banner': GREY }, { commit: 'aaa0001' });
    const pr = await send(
      { 'button--primary': GREEN, 'button--secondary': GREY, 'badge--default': PURPLE },
      { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] },
    );
    const { build, counts } = await statusOf(pr.id);
    expect(build.status).toBe('changes');
    expect(build.baseBuildId).not.toBeNull();
    expect(counts).toMatchObject({ changed: 1, new: 1, removed: 1, pending: 2 });

    const rows = await diffsOf(pr.id);
    const changed = rows.find((d) => d.kind === 'changed')!;
    expect(changed.storyId).toBe('button--primary');
    expect(changed.changedPercent).toBeGreaterThan(0);
    expect(changed.regions.length).toBe(1);
    expect(await svc.storage.exists(keys.mask(pr.id, changed.id))).toBe(true);
    expect(rows.find((d) => d.kind === 'removed')!.decision).toBe('approved');
  });

  it('uploads each image only once', async () => {
    await send({ 'a--one': BLUE, 'a--two': GREY }, { commit: 'aaa0001' });
    const dir = await makeCapture(join(work, 'dedupe'), { 'a--one': BLUE, 'a--two': GREY, 'a--three': BLUE });
    const logs: string[] = [];
    await upload({ dir, apiUrl, token, commitSha: 'aaa0002', branch: 'main', ancestors: ['aaa0001'], buildKey: 'dedupe', log: (m) => logs.push(m) });
    expect(logs.some((l) => l.includes('Uploading 0 new images (2 already stored)'))).toBe(true);
    const images = await svc.db.select().from(image);
    expect(images).toHaveLength(2);
  });

  it('approves, carries approvals to the next push, and to main after merge', async () => {
    await send({ 'button--primary': BLUE }, { commit: 'aaa0001' });
    const first = await send({ 'button--primary': GREEN }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(first.id)).build.status).toBe('changes');

    expect((await reviewDiffs(svc, first.id, 'all-pending', 'approved', 'sam')).status).toBe('approved');

    // A new push to the same PR with the same pixels needs no second review.
    const second = await send({ 'button--primary': GREEN }, { commit: 'bbb0002', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(second.id)).build.status).toBe('approved');
    const [carried] = await diffsOf(second.id);
    expect(carried.decidedBy).toBe('sam (carried forward)');

    // Another PR with the same change is not auto-approved.
    const other = await send({ 'button--primary': GREEN }, { commit: 'ccc0001', branch: 'other', pr: 8, ancestors: ['aaa0001'] });
    expect((await statusOf(other.id)).build.status).toBe('changes');

    // After merge, the main build carries the approval and becomes the next base.
    const merged = await send({ 'button--primary': GREEN }, { commit: 'ddd0001', ancestors: ['aaa0001'] });
    expect((await statusOf(merged.id)).build.status).toBe('approved');
    const next = await send({ 'button--primary': GREEN }, { commit: 'eee0001', branch: 'next', pr: 9, ancestors: ['ddd0001', 'aaa0001'] });
    const nextStatus = await statusOf(next.id);
    expect(nextStatus.build.status).toBe('passed');
    expect(nextStatus.counts.changed).toBe(0);
  });

  it('marks the build rejected when any change is rejected', async () => {
    await send({ 'a--one': BLUE, 'a--two': GREY }, { commit: 'aaa0001' });
    const pr = await send({ 'a--one': GREEN, 'a--two': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 3, ancestors: ['aaa0001'] });
    const [d1] = await diffsOf(pr.id);
    expect((await reviewDiffs(svc, pr.id, [d1.id], 'rejected', 'sam')).status).toBe('rejected');
    expect((await reviewDiffs(svc, pr.id, [d1.id], 'approved', 'sam')).status).toBe('changes');
  });

  it('waits for every shard before diffing', async () => {
    await send({ 'a--one': BLUE, 'b--one': BLUE }, { commit: 'aaa0001' });
    const shardA = await send({ 'a--one': GREEN }, { commit: 'bbb0001', branch: 'f', pr: 4, ancestors: ['aaa0001'], shard: { index: 1, total: 2 }, buildKey: 'run-1' });
    expect(shardA.status).toBe('uploading');
    const shardB = await send({ 'b--one': BLUE }, { commit: 'bbb0001', branch: 'f', pr: 4, ancestors: ['aaa0001'], shard: { index: 2, total: 2 }, buildKey: 'run-1' });
    expect(shardB.id).toBe(shardA.id);
    const { build, counts } = await statusOf(shardA.id);
    expect(build.status).toBe('changes');
    expect(counts).toMatchObject({ snapshots: 2, changed: 1, removed: 0 });
  });

  it('refuses snapshots whose images were never uploaded', async () => {
    const dir = await makeCapture(join(work, 'skip-upload'), { 'a--one': [3, 141, 59] });
    const noUpload: typeof fetch = async (input, init) => (init?.method === 'PUT' ? new Response(null, { status: 200 }) : fetch(input, init));
    await expect(upload({ dir, apiUrl, token, commitSha: 'fff0001', branch: 'main', ancestors: [], buildKey: 'skip', fetchFn: noUpload }))
      .rejects.toThrow(ApiError);
  });

  it('ignores changes below the colour threshold', async () => {
    await send({ 'a--one': [100, 100, 100] }, { commit: 'aaa0001' });
    const pr = await send({ 'a--one': [101, 100, 100] }, { commit: 'bbb0001', branch: 'f', pr: 5, ancestors: ['aaa0001'] });
    const { build, counts } = await statusOf(pr.id);
    expect(build.status).toBe('passed');
    expect(counts.changed).toBe(0);
  });
});
