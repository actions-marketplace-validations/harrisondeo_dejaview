import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import { createApp } from '../src/app.ts';
import { createProject, projectForToken } from '../src/auth.ts';
import type { Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { DevAuth, GitHubAuth, TokenCipher } from '../src/session.ts';
import { FsStorage } from '../src/storage.ts';
import { DB_URL, dbReachable, resetDatabase } from './helpers.ts';

const cipher = new TokenCipher('session-secret');

interface Repo { id: number; full_name: string; default_branch: string; private: boolean; permissions: { admin: boolean } }
const repo = (name: string, admin: boolean, id = name.length, branch = 'main'): Repo =>
  ({ id, full_name: name, default_branch: branch, private: true, permissions: { admin } });

/** GitHub with two app installations: one org with 150 repos (two pages), one personal account. */
function fakeGitHub(calls: string[]): typeof fetch {
  const org = Array.from({ length: 150 }, (_, i) => repo(`acme/repo-${String(i).padStart(3, '0')}`, i % 2 === 0, 1000 + i));
  const personal = [repo('sam/site', true, 77, 'master'), repo('sam/readonly', false, 78)];
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const page = Number(url.searchParams.get('page') ?? 1);
    if (url.pathname.endsWith('/login/oauth/access_token')) return Response.json({ access_token: 'user-token' });
    if (url.pathname === '/user') return Response.json({ login: 'sam', name: 'Sam', avatar_url: null });
    if (url.pathname === '/user/installations') return Response.json({ installations: page === 1 ? [{ id: 1 }, { id: 2 }] : [] });
    if (url.pathname === '/user/installations/1/repositories') return Response.json({ repositories: org.slice((page - 1) * 100, page * 100) });
    if (url.pathname === '/user/installations/2/repositories') return Response.json({ repositories: page === 1 ? personal : [] });
    const one = [...org, ...personal].find((r) => `/repos/${r.full_name}`.toLowerCase() === url.pathname.toLowerCase());
    if (one) return Response.json(one);
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;
}

const enabled = await dbReachable();

describe.skipIf(!enabled)('adding a project from the web app', () => {
  let work: string;
  let database: Database;
  let svc: Services;
  let server: ServerType;
  let base: string;
  let mode: 'github' | 'dev' = 'github';
  const calls: string[] = [];
  const githubAuth = new GitHubAuth({ clientId: 'c', clientSecret: 's', cipher, fetchFn: fakeGitHub(calls), apiUrl: 'https://gh.test', webUrl: 'https://gh.test' });

  async function signIn(): Promise<string> {
    const login = await fetch(`${base}/auth/login?next=/`, { redirect: 'manual' });
    const stateCookie = login.headers.getSetCookie().find((c) => c.startsWith('sw_oauth_state='))!.split(';')[0];
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const callback = await fetch(`${base}/auth/callback?code=x&state=${state}`, { redirect: 'manual', headers: { cookie: stateCookie } });
    return callback.headers.getSetCookie().find((c) => c.startsWith('sw_session='))!.split(';')[0];
  }
  const get = (cookie: string, path: string) => fetch(`${base}/api${path}`, { headers: { cookie } });
  const post = (cookie: string, path: string, body: unknown) =>
    fetch(`${base}/api${path}`, { method: 'POST', headers: { cookie, 'x-snapwise': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-newproj-'));
    await resetDatabase();
    await runMigrations(DB_URL);
    database = connect(DB_URL);
    server = serve({
      fetch: (req) => {
        const auth = mode === 'github' ? githubAuth : new DevAuth();
        return createApp(svc, { review: { auth, cipher, publicUrl: base, installUrl: async () => 'https://github.com/apps/snapwise/installations/new' } }).fetch(req);
      },
      port: 0,
    });
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    svc = { db: database.db, storage: new FsStorage(join(work, 'storage'), base, 'secret'), queue: { enqueueDiff: async () => undefined } };
  });

  beforeEach(async () => {
    mode = 'github';
    calls.length = 0;
    await svc.db.execute(sql`truncate project, image, session restart identity cascade`);
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('lists repositories from every installation, marking ones already added', async () => {
    const { project } = await createProject(svc.db, { name: 'site', repo: 'Sam/Site' });
    const cookie = await signIn();
    const body = await (await get(cookie, '/github/repos')).json() as { mode: string; installUrl: string; repos: { fullName: string; admin: boolean; projectId: string | null }[] };
    expect(body.mode).toBe('github');
    expect(body.installUrl).toBe('https://github.com/apps/snapwise/installations/new');
    expect(body.repos).toHaveLength(152);
    expect(body.repos.find((r) => r.fullName === 'sam/site')).toMatchObject({ admin: true, projectId: project.id });
    expect(body.repos.find((r) => r.fullName === 'acme/repo-001')).toMatchObject({ admin: false, projectId: null });
    expect(calls.filter((c) => c.startsWith('/user/installations/1/'))).toHaveLength(2);
  });

  it('creates a project with the branch and id from GitHub', async () => {
    const cookie = await signIn();
    const res = await post(cookie, '/projects', { repo: 'sam/site', defaultBranch: 'ignored' });
    expect(res.status).toBe(201);
    const body = await res.json() as { project: { name: string; repo: string; defaultBranch: string }; token: string };
    expect(body.project).toMatchObject({ name: 'sam/site', repo: 'sam/site', defaultBranch: 'master' });
    const proj = await projectForToken(svc.db, body.token);
    expect(proj?.githubRepoId).toBe(77);
    // And it shows in the list.
    const list = await (await get(cookie, '/projects')).json() as { projects: unknown[] };
    expect(list.projects).toHaveLength(1);
  });

  it('refuses non-admins, unknown repositories, duplicates and bad names', async () => {
    const cookie = await signIn();
    expect((await post(cookie, '/projects', { repo: 'sam/readonly' })).status).toBe(403);
    expect((await post(cookie, '/projects', { repo: 'sam/missing' })).status).toBe(404);
    expect((await post(cookie, '/projects', { repo: '../../user' })).status).toBe(400);
    expect((await post(cookie, '/projects', { repo: 'sam/site' })).status).toBe(201);
    const again = await post(cookie, '/projects', { repo: 'Sam/Site' });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe('sam/site already has a Snapwise project.');
  });

  it('needs the x-snapwise header to create', async () => {
    const cookie = await signIn();
    const res = await fetch(`${base}/api/projects`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ repo: 'sam/site' }) });
    expect(res.status).toBe(403);
  });

  it('uses a plain form with dev sign-in', async () => {
    mode = 'dev';
    const cookie = await signIn();
    expect(await (await get(cookie, '/github/repos')).json()).toEqual({ mode: 'manual' });
    const res = await post(cookie, '/projects', { repo: 'acme/web', defaultBranch: 'develop' });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { project: unknown }).project).toMatchObject({ repo: 'acme/web', defaultBranch: 'develop' });
  });
});
