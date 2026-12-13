import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { eq, sql } from 'drizzle-orm';
import { sha256 } from '@dejaview/core';
import { storybookFiles, upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, type Services } from '../src/builds.ts';
import { cleanup } from '../src/cleanup.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { build, buildStorybookFile, storybookFile, type Project, type Session } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import { TokenCipher, type AuthProvider, type GitHubUser, type Permission } from '../src/session.ts';
import { FsStorage, keys } from '../src/storage.ts';
import { StorybookGrants, storybookPath } from '../src/storybook.ts';
import { projectStats } from '../src/usage.ts';
import { BLUE, DB_URL, dbReachable, makeCapture, resetDatabase } from './helpers.ts';

class FakeAuth implements AuthProvider {
  readonly kind = 'dev' as const;
  perms = new Map<string, Permission>();
  nextUser = 'alice';
  loginUrl(state: string, callbackUrl: string) { return `${callbackUrl}?code=${this.nextUser}&state=${state}`; }
  async handleCallback(code: string): Promise<GitHubUser> { return { login: code, name: code, avatarUrl: null, token: 'gh-token' }; }
  async permission(s: Session, _p: Project): Promise<Permission> { return this.perms.get(s.userLogin) ?? 'none'; }
}

/** A folder shaped like `storybook build` output. */
async function makeStorybook(dir: string, files: Record<string, string>): Promise<string> {
  const all = {
    'index.html': '<!doctype html><title>Storybook</title><script type="module" src="./sb-manager/runtime.js"></script>',
    'iframe.html': '<!doctype html><div id="storybook-root"></div>',
    'index.json': '{"v":5,"entries":{}}',
    'sb-manager/runtime.js': 'console.log("manager")',
    ...files,
  };
  for (const [path, body] of Object.entries(all)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  return dir;
}

describe('storybook paths', () => {
  it('accepts paths inside the folder only', () => {
    for (const ok of ['index.html', 'assets/main-abc.js', 'sb-addons/a/b.css']) expect(storybookPath.safeParse(ok).success).toBe(true);
    for (const bad of ['../secret', '/etc/passwd', 'a//b', 'a/./b', 'a/../b', 'a\\b', '']) expect(storybookPath.safeParse(bad).success).toBe(false);
  });

  it('grants work for one build until they expire', () => {
    const grants = new StorybookGrants('secret');
    const g = grants.create('build-a');
    expect(grants.verify('build-a', g)).toBe(true);
    expect(grants.verify('build-b', g)).toBe(false);
    expect(new StorybookGrants('other').verify('build-a', g)).toBe(false);
    expect(grants.verify('build-a', grants.create('build-a', -10))).toBe(false);
    expect(grants.verify('build-a', 'nonsense')).toBe(false);
  });
});

const enabled = await dbReachable();

describe.skipIf(!enabled)('hosted Storybook', () => {
  let work: string;
  let database: Database;
  let svc: Services;
  let queue: InlineQueue;
  let server: ServerType;
  let base: string;
  let token: string;
  let n = 0;
  const auth = new FakeAuth();

  const send = async (storybook: string | undefined, opts: { shard?: { index: number; total: number }; buildKey?: string; commit?: string } = {}) => {
    const dir = await makeCapture(join(work, `cap-${++n}`), { 'button--primary': BLUE });
    const lines: string[] = [];
    const result = await upload({
      dir, apiUrl: base, token, commitSha: opts.commit ?? `aaa${String(n).padStart(4, '0')}`, branch: 'main', ancestors: [],
      buildKey: opts.buildKey ?? `k-${n}`, shard: opts.shard, storybookDir: storybook, log: (l) => lines.push(l),
    });
    await queue.idle();
    return { result, lines };
  };

  async function signIn(user: string): Promise<string> {
    auth.nextUser = user;
    const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
    const stateCookie = login.headers.getSetCookie().find((c) => c.startsWith('sw_oauth_state='))!.split(';')[0];
    const callback = await fetch(login.headers.get('location')!, { redirect: 'manual', headers: { cookie: stateCookie } });
    return callback.headers.getSetCookie().find((c) => c.startsWith('sw_session='))!.split(';')[0];
  }

  /** Follow the shareable link as `cookie`, and return where it sends the browser. */
  const open = async (path: string, cookie?: string) => {
    const res = await fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    return { status: res.status, location: res.headers.get('location') };
  };

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-storybook-'));
    await resetDatabase();
    await runMigrations(DB_URL);
    database = connect(DB_URL);
    let handler: (req: Request) => Response | Promise<Response> = () => new Response('starting', { status: 503 });
    server = serve({ fetch: (req) => handler(req), port: 0 });
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    svc = { db: database.db, storage: new FsStorage(join(work, 'storage'), base, 'secret'), queue: { enqueueDiff: async () => undefined } };
    queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    handler = createApp(svc, {
      review: { auth, cipher: new TokenCipher('session-secret'), publicUrl: base },
      storybookSecret: 'storybook-secret',
    }).fetch;
  });

  beforeEach(async () => {
    await svc.db.execute(sql`truncate project, image, storybook_file, session restart identity cascade`);
    ({ token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' }));
    auth.perms = new Map([['alice', 'read']]);
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('is off unless the upload names a Storybook folder', async () => {
    const { result } = await send(undefined);
    const [row] = await svc.db.select().from(build).where(eq(build.id, result.id));
    expect(row.storybookHostedAt).toBeNull();
    expect((await open(`/storybook/${result.id}`, await signIn('alice'))).status).toBe(404);
  });

  it('uploads a build\'s Storybook, and only the files the server does not have', async () => {
    const sb1 = await makeStorybook(join(work, 'sb1'), { 'assets/vendor.js': 'vendor v1', 'assets/app.js': 'app v1' });
    const first = await send(sb1);
    expect(first.lines).toContain('Uploading Storybook: 6 new files (0 already stored)');
    expect(first.lines).toContain(`Storybook: ${base}/storybook/${first.result.id}`);
    const [row] = await svc.db.select().from(build).where(eq(build.id, first.result.id));
    expect(row.storybookHostedAt).not.toBeNull();
    expect(await svc.db.select().from(buildStorybookFile).where(eq(buildStorybookFile.buildId, first.result.id))).toHaveLength(6);
    expect(await svc.storage.exists(keys.storybookFile(sha256(Buffer.from('vendor v1'))))).toBe(true);
    expect(await svc.storage.list(keys.uploads(first.result.id))).toEqual([]);

    // Only app.js changed.
    const sb2 = await makeStorybook(join(work, 'sb2'), { 'assets/vendor.js': 'vendor v1', 'assets/app.js': 'app v2' });
    const second = await send(sb2);
    expect(second.lines).toContain('Uploading Storybook: 1 new files (5 already stored)');
  });

  it('counts Storybook storage in the project stats, each file once', async () => {
    const files = { 'assets/vendor.js': 'v'.repeat(1000), 'assets/app.js': 'app one' };
    const first = await send(await makeStorybook(join(work, 'sb-stats1'), files));
    await send(await makeStorybook(join(work, 'sb-stats2'), { ...files, 'assets/app.js': 'app two' }));
    const rows = await svc.db.select().from(storybookFile);
    const total = rows.reduce((a, r) => a + r.bytes, 0);
    expect(rows).toHaveLength(7);
    const [b] = await svc.db.select().from(build).where(eq(build.id, first.result.id));
    const stats = await projectStats(svc.db, b.projectId, 'day');
    expect(stats.series.at(-1)!.storybookBytes).toBe(total);
    expect(stats.branches[0].storybookBytes).toBe(total);
    expect(stats.stored).toMatchObject({ storybookFiles: 7, storybookBytes: total });
  });

  it('is uploaded by the first shard only', async () => {
    const sb = await makeStorybook(join(work, 'sb-shards'), {});
    const two = { buildKey: 'sharded', commit: 'bbb0001' };
    const s2 = await send(sb, { ...two, shard: { index: 2, total: 2 } });
    expect(s2.lines.some((l) => l.startsWith('Uploading Storybook'))).toBe(false);
    const s1 = await send(sb, { ...two, shard: { index: 1, total: 2 } });
    expect(s1.result.id).toBe(s2.result.id);
    expect(s1.lines.some((l) => l.startsWith('Uploading Storybook'))).toBe(true);
  });

  it('warns without failing the build when the Storybook cannot be uploaded', async () => {
    const { result, lines } = await send(join(work, 'no-such-folder'));
    expect(lines.some((l) => l.startsWith('Warning: could not upload the Storybook'))).toBe(true);
    expect(result.status).not.toBe('failed');
    const [row] = await svc.db.select().from(build).where(eq(build.id, result.id));
    expect(row.shardsCompleted).toEqual([1]);
  });

  it('refuses files that do not match their hash', async () => {
    const { result } = await send(undefined);
    const files = [
      { path: 'index.html', hash: sha256(Buffer.from('index')) },
      { path: 'iframe.html', hash: sha256(Buffer.from('iframe')) },
    ];
    const call = (path: string, body: unknown) => fetch(`${base}/api/ci/builds/${result.id}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const { uploads } = await (await call('/storybook/missing', { files })).json() as { uploads: { hash: string; url: string }[] };
    expect(uploads).toHaveLength(2);
    for (const u of uploads) await fetch(u.url, { method: 'PUT', body: 'something else' });
    const res = await call('/storybook', { files });
    expect(res.status).toBe(400);
    expect(await svc.db.select().from(storybookFile)).toHaveLength(0);

    // Not a Storybook, or a path that leaves the folder.
    expect((await call('/storybook/missing', { files: [files[0]] })).status).toBe(400);
    expect((await call('/storybook/missing', { files: [...files, { path: '../x', hash: files[0].hash }] })).status).toBe(400);
  });

  it('serves the Storybook sandboxed, to people who can see the project', async () => {
    const sb = await makeStorybook(join(work, 'sb-serve'), { 'assets/app.js': 'export const x = 1;' });
    const { result } = await send(sb);
    const link = `/storybook/${result.id}?path=/story/button--primary`;

    // Not signed in: sign in first, then come back.
    expect(await open(link)).toEqual({ status: 302, location: `/auth/login?next=${encodeURIComponent(link)}` });
    // Signed in without access to the repository.
    expect((await open(link, await signIn('mallory'))).status).toBe(404);

    const { status, location } = await open(link, await signIn('alice'));
    expect(status).toBe(302);
    expect(location).toMatch(new RegExp(`^/storybooks/${result.id}/[^/]+/\\?path=/story/button--primary$`));

    const index = await fetch(`${base}${location}`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('<title>Storybook</title>');
    expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(index.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/);
    expect(index.headers.get('content-security-policy')).not.toContain('allow-same-origin');
    expect(index.headers.get('x-frame-options')).toBeNull();
    expect(index.headers.get('access-control-allow-origin')).toBe('*');
    expect(index.headers.get('set-cookie')).toBeNull();

    const root = location!.split('?')[0];
    const js = await fetch(`${base}${root}assets/app.js`);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await js.text()).toBe('export const x = 1;');
    expect((await fetch(`${base}${root}assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${base}${root.slice(0, -1)}`, { redirect: 'manual' })).headers.get('location')).toBe(root);

    // A grant for one build does not open another, and a made-up one opens nothing.
    const other = await send(await makeStorybook(join(work, 'sb-other'), {}));
    expect((await fetch(`${base}${root.replace(result.id, other.result.id)}index.html`)).status).toBe(403);
    expect((await fetch(`${base}/storybooks/${result.id}/123.abc/index.html`)).status).toBe(403);

    // The review app says the build has one.
    const cookie = await signIn('alice');
    const detail = await (await fetch(`${base}/api/builds/${result.id}`, { headers: { cookie } })).json() as { build: { storybookHosted: boolean } };
    expect(detail.build.storybookHosted).toBe(true);
  });

  it('cleanup removes Storybook files that only old builds used', async () => {
    const old = await send(await makeStorybook(join(work, 'sb-old'), { 'assets/app.js': 'old app' }));
    const kept = await send(await makeStorybook(join(work, 'sb-new'), { 'assets/app.js': 'new app' }));
    const when = new Date(Date.now() - 40 * 86_400_000);
    // The old build is not the baseline: the newer main build is.
    await svc.db.update(build).set({ createdAt: when }).where(eq(build.id, old.result.id));
    await svc.db.update(storybookFile).set({ lastUsedAt: when });

    const r = await cleanup(svc, { retentionDays: 30 });
    expect(r.builds).toBe(1);
    expect(r.storybookFiles).toBe(1);
    expect(await svc.storage.exists(keys.storybookFile(sha256(Buffer.from('old app'))))).toBe(false);
    // Shared files stay while the newer build uses them.
    expect(await svc.storage.exists(keys.storybookFile(sha256(Buffer.from('new app'))))).toBe(true);
    expect(await svc.storage.exists(keys.storybookFile(sha256(Buffer.from('console.log("manager")'))))).toBe(true);
    expect(await svc.db.select().from(buildStorybookFile).where(eq(buildStorybookFile.buildId, kept.result.id))).toHaveLength(5);
  });

  it('lists a Storybook folder with forward-slash paths', async () => {
    const dir = await makeStorybook(join(work, 'sb-list'), { 'a/b/c.css': 'x' });
    const files = await storybookFiles(dir);
    expect(files.map((f) => f.path)).toEqual(['a/b/c.css', 'iframe.html', 'index.html', 'index.json', 'sb-manager/runtime.js']);
    expect(files[0].hash).toBe(sha256(Buffer.from('x')));
    await expect(storybookFiles(join(work, 'cap-1'))).rejects.toThrow(/not a built Storybook/);
  });
});
