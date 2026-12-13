import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { eq, sql } from 'drizzle-orm';
import { sha256 } from '@dejaview/core';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { missingImages, processBuildDiffs, reviewDiffs, type Services } from '../src/builds.ts';
import { cleanup } from '../src/cleanup.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { build, diff, image } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import { FsStorage, keys } from '../src/storage.ts';
import { BLUE, DB_URL, GREEN, GREY, PURPLE, dbReachable, makeCapture, png, resetDatabase, type Colour } from './helpers.ts';

const enabled = await dbReachable();
const DAY = 86_400_000;

describe.skipIf(!enabled)('cleanup of old builds and screenshots', () => {
  let work: string;
  let database: Database;
  let svc: Services;
  let queue: InlineQueue;
  let server: ServerType;
  let apiUrl: string;
  let token: string;
  let n = 0;

  const send = async (stories: Record<string, Colour>, opts: { commit: string; branch?: string; pr?: number; ancestors?: string[] }) => {
    const dir = await makeCapture(join(work, `cap-${++n}`), stories);
    const result = await upload({
      dir, apiUrl, token, commitSha: opts.commit, branch: opts.branch ?? 'main', prNumber: opts.pr,
      ancestors: opts.ancestors ?? [], buildKey: `key-${n}`,
    });
    await queue.idle();
    return result;
  };
  /** A main build that becomes the baseline: its changes are approved, as after a merged pull request. */
  const mainBuild = async (stories: Record<string, Colour>, commit: string, ancestors: string[] = []) => {
    const b = await send(stories, { commit, ancestors });
    const [row] = await svc.db.select().from(build).where(eq(build.id, b.id));
    if (row.status === 'changes') await reviewDiffs(svc, b.id, 'all-pending', 'approved', 'sam');
    return b;
  };
  /** Make a build, and the images it uploaded, look `days` days old. */
  const age = async (buildId: string, days: number) => {
    const when = new Date(Date.now() - days * DAY);
    await svc.db.update(build).set({ createdAt: when }).where(eq(build.id, buildId));
    await svc.db.execute(sql`update image set last_used_at = ${when.toISOString()}
      where hash in (select image_hash from snapshot where build_id = ${buildId})`);
  };
  const buildIds = async () => (await svc.db.select({ id: build.id }).from(build)).map((b) => b.id).sort();
  const stored = (colour: Colour) => svc.storage.exists(keys.image(sha256(png(colour))));
  const imageRow = async (colour: Colour) => (await svc.db.select().from(image).where(eq(image.hash, sha256(png(colour)))))[0];

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-cleanup-'));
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

  it('removes old builds and their unused screenshots, but keeps the current baseline', async () => {
    const first = await mainBuild({ 'card--a': BLUE, 'card--b': PURPLE }, 'c000001');
    const second = await mainBuild({ 'card--a': GREEN, 'card--b': PURPLE }, 'c000002', ['c000001']);
    const third = await mainBuild({ 'card--a': GREEN, 'card--b': PURPLE }, 'c000003', ['c000002']);
    await age(first.id, 60);
    await age(second.id, 50);
    await age(third.id, 45);

    const r = await cleanup(svc, { retentionDays: 30 });

    // The third build is the newest accepted main build: the baseline. It stays, though old.
    expect(await buildIds()).toEqual([third.id]);
    expect(r).toMatchObject({ builds: 2, images: 1, diffImages: 3 });
    // BLUE was only used by removed builds. PURPLE and GREEN are in the baseline.
    expect(await stored(BLUE)).toBe(false);
    expect(await imageRow(BLUE)).toBeUndefined();
    expect(await stored(PURPLE)).toBe(true);
    expect(await stored(GREEN)).toBe(true);

    // A new pull request still compares with the baseline.
    const pr = await send({ 'card--a': GREY, 'card--b': PURPLE }, { commit: 'f000001', branch: 'feat', pr: 7, ancestors: ['c000003'] });
    const [row] = await svc.db.select().from(build).where(eq(build.id, pr.id));
    expect(row.baseBuildId).toBe(third.id);
    expect(row.status).toBe('changes');
  });

  it('keeps the "before" image of every diff that stays', async () => {
    const first = await mainBuild({ 'card--a': BLUE }, 'c000001');
    const second = await mainBuild({ 'card--a': GREEN }, 'c000002', ['c000001']);
    await age(first.id, 60);
    await age(second.id, 45);

    await cleanup(svc, { retentionDays: 30 });

    // The baseline's own diff shows BLUE as its "before" image.
    expect(await buildIds()).toEqual([second.id]);
    expect(await stored(BLUE)).toBe(true);
  });

  it('removes diff, mask and heatmap images of removed builds', async () => {
    const base = await mainBuild({ 'card--a': BLUE }, 'c000001');
    const pr = await send({ 'card--a': GREEN }, { commit: 'f000001', branch: 'feat', pr: 3, ancestors: ['c000001'] });
    const [d] = await svc.db.select().from(diff).where(eq(diff.buildId, pr.id));
    const diffKeys = [keys.diff(pr.id, d.id), keys.mask(pr.id, d.id), keys.heatmap(pr.id, d.id)];
    for (const k of diffKeys) expect(await svc.storage.exists(k)).toBe(true);
    await age(pr.id, 40);

    const r = await cleanup(svc, { retentionDays: 30 });

    expect(r.builds).toBe(1);
    expect(r.diffImages).toBe(3);
    for (const k of diffKeys) expect(await svc.storage.exists(k)).toBe(false);
    expect(await buildIds()).toEqual([base.id]);
    expect(await stored(GREEN)).toBe(false);
  });

  it('keeps the base build of a build that stays', async () => {
    const old = await mainBuild({ 'card--a': BLUE }, 'c000001');
    const newer = await mainBuild({ 'card--a': PURPLE }, 'c000002', ['c000001']);
    // A pull request from before c2 that is still being worked on: it compares with c1.
    const pr = await send({ 'card--a': GREEN }, { commit: 'f000001', branch: 'feat', pr: 4, ancestors: ['c000001'] });
    await age(old.id, 50);
    await age(newer.id, 40);

    await cleanup(svc, { retentionDays: 30 });

    expect(await buildIds()).toEqual([old.id, newer.id, pr.id].sort());
    expect(await stored(BLUE)).toBe(true);
  });

  it('keeps images that an upload used recently, even when no build points to them yet', async () => {
    const first = await mainBuild({ 'card--a': BLUE }, 'c000001');
    const second = await mainBuild({ 'card--a': PURPLE }, 'c000002', ['c000001']);
    const third = await mainBuild({ 'card--a': PURPLE }, 'c000003', ['c000002']);
    for (const b of [first, second, third]) await age(b.id, 60);
    // A CI run asks which images to upload: BLUE is stored, so it will not upload it again.
    expect(await missingImages(svc, third.id, [sha256(png(BLUE))])).toEqual([]);

    const r = await cleanup(svc, { retentionDays: 30 });

    expect(r).toMatchObject({ builds: 2, images: 0 });
    expect(await stored(BLUE)).toBe(true);
  });

  it('keeps approvals and screenshots of recent pull request builds', async () => {
    const base = await mainBuild({ 'card--a': BLUE }, 'c000001');
    const pr = await send({ 'card--a': GREEN }, { commit: 'f000001', branch: 'feat', pr: 5, ancestors: ['c000001'] });
    await reviewDiffs(svc, pr.id, 'all-pending', 'approved', 'sam');
    await age(base.id, 90);

    const r = await cleanup(svc, { retentionDays: 30 });

    expect(r).toMatchObject({ builds: 0, images: 0 });
    expect(await buildIds()).toEqual([base.id, pr.id].sort());
  });

  it('changes nothing in a dry run', async () => {
    const first = await mainBuild({ 'card--a': BLUE }, 'c000001');
    const second = await mainBuild({ 'card--a': PURPLE }, 'c000002', ['c000001']);
    const third = await mainBuild({ 'card--a': PURPLE }, 'c000003', ['c000002']);
    for (const b of [first, second, third]) await age(b.id, 60);
    const before = await buildIds();

    // Images orphaned by the dry run's builds are not counted: those builds still exist.
    const r = await cleanup(svc, { retentionDays: 30, dryRun: true });

    expect(r.builds).toBe(2);
    expect(await buildIds()).toEqual(before);
    expect(await stored(BLUE)).toBe(true);
  });
});
