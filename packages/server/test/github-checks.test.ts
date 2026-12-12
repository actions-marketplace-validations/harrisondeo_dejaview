import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, reviewDiffs, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { GitHubChecks } from '../src/github-checks.ts';
import { InlineQueue } from '../src/queue.ts';
import { FsStorage } from '../src/storage.ts';
import { BLUE, DB_URL, GREEN, GREY, PURPLE, dbReachable, makeCapture, resetDatabase, type Colour } from './helpers.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Call { method: string; path: string; auth: string; body?: Record<string, unknown> }

/** A fake GitHub API that records calls. Installed on acme/web only. */
function fakeGitHub(calls: Call[]): typeof fetch {
  let nextId = 100;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = { method: init?.method ?? 'GET', path: url.pathname, auth: String((init?.headers as Record<string, string>)?.authorization ?? ''), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.path === '/repos/acme/web/installation') return Response.json({ id: 42 });
    if (call.path.endsWith('/installation')) return new Response('Not Found', { status: 404 });
    if (call.path === '/app/installations/42/access_tokens') return Response.json({ token: 'inst-token', expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
    if (call.method === 'POST' && call.path === '/repos/acme/web/check-runs') return Response.json({ id: nextId++ }, { status: 201 });
    if (call.method === 'PATCH' && call.path.startsWith('/repos/acme/web/check-runs/')) return Response.json({ id: Number(call.path.split('/').pop()) });
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
}

function verifyJwt(jwt: string): Record<string, unknown> {
  const [h, p, s] = jwt.split('.');
  const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'));
  expect(ok).toBe(true);
  return JSON.parse(Buffer.from(p, 'base64url').toString());
}

const enabled = await dbReachable();

describe.skipIf(!enabled)('pull request checks', () => {
  let work: string;
  let database: Database;
  let svc: Services;
  let queue: InlineQueue;
  let server: ServerType;
  let base: string;
  const calls: Call[] = [];
  const logs: string[] = [];
  let n = 0;

  const send = async (token: string, stories: Record<string, Colour>, opts: { commit: string; branch?: string; pr?: number; ancestors?: string[] }) => {
    const dir = await makeCapture(join(work, `cap-${++n}`), stories);
    const r = await upload({ dir, apiUrl: base, token, commitSha: opts.commit, branch: opts.branch ?? 'main', prNumber: opts.pr, ancestors: opts.ancestors ?? [], buildKey: `k${n}` });
    await queue.idle();
    return r;
  };
  const checkCalls = (sha?: string) => calls.filter((c) => c.path.includes('/check-runs') && (!sha || c.body?.head_sha === sha));

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-checks-'));
    await resetDatabase();
    await runMigrations(DB_URL);
    database = connect(DB_URL);
    let handler: (req: Request) => Response | Promise<Response> = () => new Response('starting', { status: 503 });
    server = serve({ fetch: (req) => handler(req), port: 0 });
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    svc = { db: database.db, storage: new FsStorage(join(work, 'storage'), base, 's'), queue: { enqueueDiff: async () => undefined } };
    const checks = new GitHubChecks(database.db, { appId: '12345', privateKey: pem, publicUrl: 'https://snapwise.example.com', fetchFn: fakeGitHub(calls), log: (m) => logs.push(m) });
    svc.onStatus = (b, counts) => checks.sync(b, counts);
    queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    handler = createApp(svc).fetch;
  });

  beforeEach(async () => {
    calls.length = 0;
    logs.length = 0;
    await svc.db.execute(sql`truncate project, image restart identity cascade`);
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('signs in as the app with a valid JWT, then uses an installation token', async () => {
    const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    await send(token, { 'a--one': BLUE }, { commit: 'aaa0001' });
    const install = calls.find((c) => c.path === '/repos/acme/web/installation')!;
    const claims = verifyJwt(install.auth.replace('Bearer ', ''));
    expect(claims.iss).toBe('12345');
    expect(Number(claims.exp) - Number(claims.iat)).toBeLessThanOrEqual(600);
    expect(checkCalls().every((c) => c.auth === 'Bearer inst-token')).toBe(true);
  });

  it('shows the baseline build on main as a passing check', async () => {
    const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    await send(token, { 'a--one': BLUE }, { commit: 'aaa0001' });
    const runs = checkCalls('aaa0001');
    expect(runs[0]).toMatchObject({ method: 'POST', body: { name: 'Snapwise', status: 'in_progress' } });
    expect(runs.at(-1)!.body).toMatchObject({ status: 'completed', conclusion: 'success', details_url: expect.stringMatching(/^https:\/\/snapwise\.example\.com\/builds\//) });
    expect(runs.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('asks for review on changes, turns green on approval, red on rejection', async () => {
    const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    await send(token, { 'a--one': BLUE, 'a--two': GREY }, { commit: 'aaa0001' });
    const pr = await send(token, { 'a--one': GREEN, 'a--two': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
    let runs = checkCalls('bbb0001');
    expect(runs.map((c) => (c.body as { status: string }).status)).toEqual(['in_progress', 'in_progress', 'completed']);
    expect(runs.at(-1)!.body).toMatchObject({ conclusion: 'action_required', output: { title: '2 changes to review' } });
    expect(runs.slice(1).every((c) => c.method === 'PATCH')).toBe(true);

    const [diffA] = (await svc.db.execute(sql`select id from diff where build_id = ${pr.id} order by story_id`)) as unknown as { id: string }[];
    await reviewDiffs(svc, pr.id, [diffA.id], 'rejected', 'sam');
    expect(checkCalls('bbb0001').at(-1)!.body).toMatchObject({ conclusion: 'failure', output: { title: '1 change rejected' } });

    await reviewDiffs(svc, pr.id, [diffA.id], 'approved', 'sam');
    await reviewDiffs(svc, pr.id, 'all-pending', 'approved', 'sam');
    runs = checkCalls('bbb0001');
    expect(runs.at(-1)!.body).toMatchObject({ status: 'completed', conclusion: 'success', output: { title: '2 changes approved' } });
    expect(runs.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('logs and carries on when the app is not installed on the repository', async () => {
    const { token } = await createProject(svc.db, { name: 'other', repo: 'acme/other' });
    const b = await send(token, { 'a--one': BLUE }, { commit: 'ccc0001' });
    expect(b.status).not.toBe('failed');
    expect(checkCalls()).toHaveLength(0);
    expect(logs.some((l) => l.includes('not installed on acme/other'))).toBe(true);
  });

  it('accepts the private key as base64', () => {
    const checks = new GitHubChecks(database.db, { appId: '1', privateKey: Buffer.from(pem).toString('base64'), publicUrl: 'x' });
    expect(verifyJwt(checks.appJwt()).iss).toBe('1');
  });
});
