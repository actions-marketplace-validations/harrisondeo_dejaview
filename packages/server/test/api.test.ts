import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { sql, eq } from 'drizzle-orm';
import { upload, ApiError } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, reviewDiffs, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { diff, image, project, usage } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import { FsStorage, keys } from '../src/storage.ts';
import { fillMissingSizes, projectStats } from '../src/usage.ts';
import { BLUE, DB_URL, GREEN, GREY, PURPLE, dbReachable, makeCapture, png, resetDatabase, type Colour } from './helpers.ts';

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
    work = await mkdtemp(join(tmpdir(), 'sw-api-'));
    await resetDatabase();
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

  it('checks uploads against their hash, so nobody can replace a shared screenshot', async () => {
    await send({ 'a--one': BLUE }, { commit: 'aaa0001' });
    const call = (path: string, body: unknown) => fetch(`${apiUrl}/api/ci${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    // A colour no other test uses, so the shared images do not have it yet.
    const green = png([201, 17, 99]);
    const greenHash = createHash('sha256').update(green).digest('hex');
    const shot = { storyId: 'a--one', title: 'a', name: 'one', viewport: '1280x800', hash: greenHash, width: 120, height: 40 };
    const newBuild = async (key: string) => ((await (await call('/builds', { buildKey: key, commitSha: 'bbb0001', branch: 'f', ancestors: ['aaa0001'] })).json()) as { build: { id: string } }).build.id;
    const putTo = async (buildId: string, body: Uint8Array) => {
      const { uploads } = await (await call(`/builds/${buildId}/missing`, { hashes: [greenHash] })).json() as { uploads: { url: string }[] };
      expect(uploads).toHaveLength(1);
      expect(uploads[0].url).toContain(`/uploads/${buildId}/`);
      expect((await fetch(uploads[0].url, { method: 'PUT', body: new Uint8Array(body) })).status).toBe(200);
      return uploads[0].url;
    };

    // Wrong content for the hash: refused, and nothing reaches the shared images.
    const bad = await newBuild('bad');
    await putTo(bad, png(PURPLE));
    const refused = await call(`/builds/${bad}/snapshots`, { shard: 1, snapshots: [shot] });
    expect(refused.status).toBe(400);
    expect(await svc.storage.exists(keys.image(greenHash))).toBe(false);
    expect(await svc.storage.list(keys.uploads(bad))).toEqual([]);

    // The right content is stored. Using the same link again later only changes the build's own upload folder.
    const good = await newBuild('good');
    const url = await putTo(good, green);
    expect((await call(`/builds/${good}/snapshots`, { shard: 1, snapshots: [shot] })).status).toBe(200);
    expect((await fetch(url, { method: 'PUT', body: new Uint8Array(png(PURPLE)) })).status).toBe(200);
    expect(Buffer.from(await svc.storage.get(keys.image(greenHash))).equals(green)).toBe(true);
    // Finishing the build clears its upload folder.
    expect((await call(`/builds/${good}/shards/1/complete`, {})).status).toBe(200);
    await queue.idle();
    expect(await svc.storage.list(keys.uploads(good))).toEqual([]);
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

  it('carries an approval over to rendering noise, but not to a real change', async () => {
    await send({ 'button--primary': BLUE }, { commit: 'aaa0001' });
    const first = await send({ 'button--primary': GREEN }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
    await reviewDiffs(svc, first.id, 'all-pending', 'approved', 'sam');

    // A re-run whose screenshot differs by an invisible amount keeps the approval.
    const noisy = await send({ 'button--primary': [GREEN[0], GREEN[1], GREEN[2] + 1] }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(noisy.id)).build.status).toBe('approved');
    expect((await diffsOf(noisy.id))[0].decidedBy).toBe('sam (carried forward)');

    // A real change after the approval needs a new review.
    const changed = await send({ 'button--primary': PURPLE }, { commit: 'bbb0002', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(changed.id)).build.status).toBe('changes');
  });

  it('never lets small differences add up past what a person approved', async () => {
    const grey = (v: number): Colour => [v, v, v];
    await send({ 'button--primary': BLUE }, { commit: 'aaa0001' });
    const approved = await send({ 'button--primary': grey(120) }, { commit: 'bbb0001', branch: 'f', pr: 9, ancestors: ['aaa0001'] });
    await reviewDiffs(svc, approved.id, 'all-pending', 'approved', 'sam');
    // Close to what sam approved: carried over.
    const step1 = await send({ 'button--primary': grey(135) }, { commit: 'bbb0002', branch: 'f', pr: 9, ancestors: ['aaa0001'] });
    expect((await statusOf(step1.id)).build.status).toBe('approved');
    // Close to step 1, but not to what sam approved: must be reviewed again.
    const step2 = await send({ 'button--primary': grey(150) }, { commit: 'bbb0003', branch: 'f', pr: 9, ancestors: ['aaa0001'] });
    expect((await statusOf(step2.id)).build.status).toBe('changes');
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

  it('supersedes unreviewed builds of a branch once a newer build of it is compared, without approving anything', async () => {
    await send({ 'a--one': BLUE, 'a--two': BLUE }, { commit: 'aaa0001' });
    const first = await send({ 'a--one': GREEN, 'a--two': BLUE }, { commit: 'bbb0001', branch: 'f', pr: 4, ancestors: ['aaa0001'] });
    const rejected = await send({ 'a--one': GREEN, 'a--two': BLUE }, { commit: 'bbb0002', branch: 'f', pr: 4, ancestors: ['aaa0001'] });
    await reviewDiffs(svc, rejected.id, 'all-pending', 'rejected', 'sam');
    const other = await send({ 'a--one': GREEN, 'a--two': BLUE }, { commit: 'ccc0001', branch: 'g', pr: 5, ancestors: ['aaa0001'] });
    const latest = await send({ 'a--one': GREEN, 'a--two': PURPLE }, { commit: 'bbb0003', branch: 'f', pr: 4, ancestors: ['aaa0001'] });

    expect((await statusOf(first.id)).build.status).toBe('superseded');
    expect((await statusOf(rejected.id)).build.status).toBe('superseded');
    expect((await statusOf(other.id)).build.status).toBe('changes');
    const { build: newest, counts } = await statusOf(latest.id);
    expect(newest.status).toBe('changes');
    expect(counts).toMatchObject({ changed: 2, pending: 2, approved: 0 });
    const rows = await svc.db.execute(sql`select superseded_by from build where id in (${first.id}, ${rejected.id})`) as unknown as { superseded_by: string }[];
    expect(rows.every((r) => r.superseded_by === latest.id)).toBe(true);
    await expect(reviewDiffs(svc, first.id, 'all-pending', 'approved', 'sam')).rejects.toThrow(/superseded/);
  });

  it('leaves approved builds alone, and supersedes a build when a newer one finished first', async () => {
    await send({ 'a--one': BLUE, 'b--one': BLUE }, { commit: 'aaa0001' });
    const approved = await send({ 'a--one': GREEN, 'b--one': BLUE }, { commit: 'bbb0001', branch: 'f', pr: 4, ancestors: ['aaa0001'] });
    await reviewDiffs(svc, approved.id, 'all-pending', 'approved', 'sam');
    const slow = await send({ 'a--one': PURPLE }, { commit: 'bbb0002', branch: 'f', pr: 4, ancestors: ['aaa0001'], shard: { index: 1, total: 2 }, buildKey: 'slow' });
    const fast = await send({ 'a--one': GREY, 'b--one': BLUE }, { commit: 'bbb0003', branch: 'f', pr: 4, ancestors: ['aaa0001'] });
    await send({ 'b--one': BLUE }, { commit: 'bbb0002', branch: 'f', pr: 4, ancestors: ['aaa0001'], shard: { index: 2, total: 2 }, buildKey: 'slow' });

    expect((await statusOf(approved.id)).build.status).toBe('approved');
    expect((await statusOf(slow.id)).build.status).toBe('superseded');
    expect((await statusOf(fast.id)).build.status).toBe('changes');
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

  it('counts snapshots and storage per day and branch, and keeps the history when sizes are found later', async () => {
    await send({ 'a--x': BLUE, 'b--x': GREEN }, { commit: 'ccc0001' });
    await send({ 'a--x': PURPLE, 'b--x': GREEN }, { commit: 'ccc0002', branch: 'feature', ancestors: ['ccc0001'] });
    const [p] = await svc.db.select().from(project);
    const stats = await projectStats(svc.db, p.id, 'day');
    expect(stats.series).toHaveLength(30);
    const today = stats.series.at(-1)!;
    const imageBytes = (await svc.db.select().from(image)).reduce((a, i) => a + i.bytes!, 0);
    expect(today).toMatchObject({ builds: 2, snapshots: 4, imageBytes });
    expect(today.diffBytes).toBeGreaterThan(0);
    expect(stats.branches.map((b) => [b.branch, b.builds, b.snapshots])).toEqual([['feature', 1, 2], ['main', 1, 2]]);
    expect(stats.branches.find((b) => b.branch === 'main')!.imageBytes).toBeGreaterThan(stats.branches.find((b) => b.branch === 'feature')!.imageBytes);
    expect(stats.stored).toMatchObject({ builds: 2, snapshots: 4, images: 3, imageBytes, diffBytes: today.diffBytes, unsized: 0 });
    for (const period of ['week', 'month'] as const) {
      expect((await projectStats(svc.db, p.id, period)).series.at(-1)).toMatchObject({ builds: 2, snapshots: 4, imageBytes });
    }

    // As after an upgrade: stored files without sizes, and no bytes in the history.
    await svc.db.update(image).set({ bytes: null });
    await svc.db.update(diff).set({ bytes: null });
    await svc.db.update(usage).set({ imageBytes: 0, diffBytes: 0 });
    expect((await projectStats(svc.db, p.id, 'day')).stored.unsized).toBe(3);
    await fillMissingSizes(svc);
    await fillMissingSizes(svc);
    expect(await projectStats(svc.db, p.id, 'day')).toEqual(stats);
  });
});
