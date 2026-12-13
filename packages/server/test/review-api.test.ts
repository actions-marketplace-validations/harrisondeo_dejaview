import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { localPath } from '../src/review-api.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import type { Project, Session } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import { TokenCipher, type AuthProvider, type GitHubUser, type Permission } from '../src/session.ts';
import { FsStorage } from '../src/storage.ts';
import { BLUE, DB_URL, GREEN, GREY, PURPLE, dbReachable, makeCapture, resetDatabase, type Colour } from './helpers.ts';

/** Signs in whoever the code names; permissions come from a table keyed by login. */
class FakeAuth implements AuthProvider {
  readonly kind = 'dev' as const;
  perms = new Map<string, Permission>();
  loginUrl(state: string, callbackUrl: string) { return `${callbackUrl}?code=${this.nextUser}&state=${state}`; }
  nextUser = 'alice';
  async handleCallback(code: string): Promise<GitHubUser> { return { login: code, name: code.toUpperCase(), avatarUrl: null, token: 'gh-token' }; }
  async permission(s: Session, _p: Project): Promise<Permission> { return this.perms.get(s.userLogin) ?? 'none'; }
}

const enabled = await dbReachable();

describe.skipIf(!enabled)('review API', () => {
  let work: string;
  let database: Database;
  let svc: Services;
  let queue: InlineQueue;
  let server: ServerType;
  let base: string;
  let token: string;
  let projectId: string;
  const auth = new FakeAuth();
  let n = 0;

  const send = async (stories: Record<string, Colour>, opts: { commit: string; branch?: string; pr?: number; ancestors?: string[] }) => {
    const dir = await makeCapture(join(work, `cap-${++n}`), stories);
    const result = await upload({ dir, apiUrl: base, token, commitSha: opts.commit, branch: opts.branch ?? 'main', prNumber: opts.pr, ancestors: opts.ancestors ?? [], buildKey: `k-${n}` });
    await queue.idle();
    return result;
  };

  /** Sign in through /auth/login and /auth/callback; returns the session cookie. */
  async function signIn(user: string): Promise<string> {
    auth.nextUser = user;
    const login = await fetch(`${base}/auth/login?next=/projects`, { redirect: 'manual' });
    const stateCookie = login.headers.getSetCookie().find((c) => c.startsWith('sw_oauth_state='))!.split(';')[0];
    const callback = await fetch(login.headers.get('location')!, { redirect: 'manual', headers: { cookie: stateCookie } });
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/projects');
    return callback.headers.getSetCookie().find((c) => c.startsWith('sw_session='))!.split(';')[0];
  }

  const api = (cookie: string) => ({
    get: (path: string) => fetch(`${base}/api${path}`, { headers: { cookie } }),
    post: (path: string, body: unknown, extra: Record<string, string> = { 'x-dejaview': '1' }) =>
      fetch(`${base}/api${path}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) }),
  });

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-review-'));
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
    handler = createApp(svc, { review: { auth, cipher: new TokenCipher('session-secret'), publicUrl: base } }).fetch;
  });

  beforeEach(async () => {
    await svc.db.execute(sql`truncate project, image, session restart identity cascade`);
    const created = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    token = created.token;
    projectId = created.project.id;
    auth.perms = new Map([['alice', 'write'], ['bob', 'read']]);
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('needs a session for the API', async () => {
    expect((await fetch(`${base}/api/me`)).status).toBe(401);
    const cookie = await signIn('alice');
    const me = await (await api(cookie).get('/me')).json();
    expect(me).toMatchObject({ login: 'alice', name: 'ALICE' });
  });

  it('only goes back to pages on this server after sign-in', async () => {
    expect(localPath('/projects/1?x=1#y')).toBe('/projects/1?x=1#y');
    for (const bad of ['//evil.example', '/\\evil.example', '/\\/evil.example', 'https://evil.example', '/\t/evil.example', undefined, '']) {
      expect(localPath(bad)).toBe('/');
    }
    const login = await fetch(`${base}/auth/login?next=${encodeURIComponent('/\\evil.example')}`, { redirect: 'manual' });
    const state = decodeURIComponent(login.headers.getSetCookie().find((c) => c.startsWith('sw_oauth_state='))!.split(';')[0].split('=')[1]);
    expect(JSON.parse(state).next).toBe('/');
  });

  it('may not be shown in a frame on other sites', async () => {
    for (const path of ['/', '/api/me', '/health']) {
      const res = await fetch(`${base}${path}`);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('refuses a callback whose state does not match', async () => {
    const res = await fetch(`${base}/auth/callback?code=alice&state=forged`, { redirect: 'manual' });
    expect(res.status).toBe(400);
  });

  it('stores the GitHub token encrypted', async () => {
    await signIn('alice');
    const [row] = await svc.db.execute(sql`select github_token from session`) as unknown as { github_token: string }[];
    expect(row.github_token).not.toContain('gh-token');
    expect(new TokenCipher('session-secret').decrypt(row.github_token)).toBe('gh-token');
  });

  it('lists only projects the user can see, with the latest build', async () => {
    await send({ 'a--one': BLUE }, { commit: 'aaa0001' });
    const alice = await (await api(await signIn('alice')).get('/projects')).json();
    expect(alice.projects).toHaveLength(1);
    expect(alice.projects[0]).toMatchObject({ name: 'web', permission: 'write', latestBuild: { number: 1, status: 'passed' } });
    expect(alice.hidden).toBe(0);
    const carol = await (await api(await signIn('carol')).get('/projects')).json();
    expect(carol.projects).toHaveLength(0);
    expect(carol.hidden).toBe(1);
    expect((await api(await signIn('carol')).get(`/projects/${projectId}/builds`)).status).toBe(404);
  });

  it('pages through builds newest first', async () => {
    for (let i = 1; i <= 5; i++) await send({ 'a--one': BLUE }, { commit: `aaa000${i}`, ancestors: i > 1 ? [`aaa000${i - 1}`] : [] });
    const a = api(await signIn('alice'));
    const page1 = await (await a.get(`/projects/${projectId}/builds?limit=2`)).json();
    expect(page1.builds.map((b: { number: number }) => b.number)).toEqual([5, 4]);
    const page2 = await (await a.get(`/projects/${projectId}/builds?limit=2&before=${page1.nextBefore}`)).json();
    expect(page2.builds.map((b: { number: number }) => b.number)).toEqual([3, 2]);
  });

  it('returns diffs with image URLs that load', async () => {
    await send({ 'button--primary': BLUE, 'legacy--banner': GREY }, { commit: 'aaa0001' });
    const pr = await send({ 'button--primary': GREEN, 'badge--new': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 1, ancestors: ['aaa0001'] });
    const a = api(await signIn('alice'));
    const detail = await (await a.get(`/builds/${pr.id}`)).json();
    expect(detail.build).toMatchObject({ number: 2, status: 'changes', counts: { changed: 1, new: 1, removed: 1, pending: 2 } });
    expect(detail.base).toMatchObject({ number: 1 });
    const { diffs } = await (await a.get(`/builds/${pr.id}/diffs`)).json();
    const changed = diffs.find((d: { kind: string }) => d.kind === 'changed');
    for (const key of ['base', 'head', 'diff', 'mask', 'heatmap']) {
      const res = await fetch(changed.urls[key]);
      expect(res.status, key).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
    }
    expect(diffs.find((d: { kind: string }) => d.kind === 'new').urls.base).toBeNull();
  });

  it('lets writers approve, reject and undo; readers only view', async () => {
    await send({ 'a--one': BLUE, 'a--two': GREY }, { commit: 'aaa0001' });
    const pr = await send({ 'a--one': GREEN, 'a--two': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 1, ancestors: ['aaa0001'] });
    const alice = api(await signIn('alice'));
    const bob = api(await signIn('bob'));
    const { diffs } = await (await alice.get(`/builds/${pr.id}/diffs`)).json();
    const [d1, d2] = diffs.map((d: { id: string }) => d.id);

    expect((await bob.post(`/builds/${pr.id}/review`, { decision: 'approved', all: true })).status).toBe(403);
    expect((await alice.post(`/builds/${pr.id}/review`, { decision: 'approved', all: true }, {})).status).toBe(403);
    expect((await alice.post(`/builds/${pr.id}/review`, { decision: 'approved' })).status).toBe(400);

    let res = await (await alice.post(`/builds/${pr.id}/review`, { decision: 'approved', diffIds: [d1] })).json();
    expect(res.build).toMatchObject({ status: 'changes', counts: { approved: 1, pending: 1 } });
    res = await (await alice.post(`/builds/${pr.id}/review`, { decision: 'rejected', diffIds: [d2] })).json();
    expect(res.build.status).toBe('rejected');
    res = await (await alice.post(`/builds/${pr.id}/review`, { decision: 'pending', diffIds: [d2] })).json();
    expect(res.build.status).toBe('changes');
    res = await (await alice.post(`/builds/${pr.id}/review`, { decision: 'approved', all: true })).json();
    expect(res.build.status).toBe('approved');

    const after = await (await alice.get(`/builds/${pr.id}/diffs`)).json();
    expect(after.diffs.every((d: { decidedBy: string }) => d.decidedBy === 'alice')).toBe(true);
  });

  it('approves every pending change in one folder', async () => {
    await send({ 'forms-input--a': BLUE, 'forms-select--b': BLUE, 'nav--c': BLUE }, { commit: 'aaa0001' });
    const pr = await send({ 'forms-input--a': GREEN, 'forms-select--b': GREEN, 'nav--c': GREEN }, { commit: 'bbb0001', branch: 'f', pr: 1, ancestors: ['aaa0001'] });
    // makeCapture uses the part before "--" as the title, so make nested titles.
    await svc.db.execute(sql`update diff set title = 'Forms/' || title where story_id like 'forms-%'`);
    const alice = api(await signIn('alice'));
    const res = await (await alice.post(`/builds/${pr.id}/review`, { decision: 'approved', folder: 'Forms' })).json();
    expect(res.build.counts).toMatchObject({ approved: 2, pending: 1 });
  });

  it('signs out', async () => {
    const cookie = await signIn('alice');
    // Another site cannot sign people out: it cannot set the header.
    expect((await fetch(`${base}/auth/logout`, { method: 'POST', headers: { cookie } })).status).toBe(403);
    expect((await api(cookie).get('/me')).status).toBe(200);
    const res = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { cookie, 'x-dejaview': '1' } });
    expect(res.status).toBe(200);
    expect((await api(cookie).get('/me')).status).toBe(401);
  });
});
