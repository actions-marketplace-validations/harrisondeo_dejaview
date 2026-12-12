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
import { NO_COUNTS, processBuildDiffs, reviewDiffs, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { GitHubChecks } from '../src/github-checks.ts';
import { MAX_ROWS, commentBodyFor } from '../src/github-comment.ts';
import type { Build } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import { FsStorage } from '../src/storage.ts';
import { BLUE, DB_URL, GREEN, GREY, PURPLE, dbReachable, makeCapture, resetDatabase, type Colour } from './helpers.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Call { method: string; path: string; auth: string; body?: Record<string, unknown> }

interface Comment { id: number; issue: number; body: string; performed_via_github_app: { id: number } }

/** A fake GitHub API that records calls. Installed on acme/web only. */
function fakeGitHub(calls: Call[], comments: Comment[] = [], options: { commentStatus?: number } = {}): typeof fetch {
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
    const listMatch = call.path.match(/^\/repos\/acme\/web\/issues\/(\d+)\/comments$/);
    if (listMatch && call.method === 'GET') return Response.json(comments.filter((c) => c.issue === Number(listMatch[1])));
    if (listMatch && call.method === 'POST') {
      if (options.commentStatus) return new Response('Resource not accessible by integration', { status: options.commentStatus });
      const c = { id: nextId++, issue: Number(listMatch[1]), body: String(call.body!.body), performed_via_github_app: { id: 12345 } };
      comments.push(c);
      return Response.json(c, { status: 201 });
    }
    const editMatch = call.path.match(/^\/repos\/acme\/web\/issues\/comments\/(\d+)$/);
    if (editMatch && call.method === 'PATCH') {
      const c = comments.find((x) => x.id === Number(editMatch[1]));
      if (!c) return new Response('Not Found', { status: 404 });
      c.body = String(call.body!.body);
      return Response.json(c);
    }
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
  const comments: Comment[] = [];
  let checks: GitHubChecks;
  /** Use a GitHubChecks with other options, as after a restart. */
  const useChecks = (fetchFn: typeof fetch, extra: Partial<ConstructorParameters<typeof GitHubChecks>[1]> = {}) => {
    checks = new GitHubChecks(database.db, { appId: '12345', privateKey: pem, publicUrl: 'https://dejaview.example.com', fetchFn, log: (m) => logs.push(m), ...extra });
  };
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
    useChecks(fakeGitHub(calls, comments));
    svc.onStatus = (b, counts) => checks.sync(b, counts);
    queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    handler = createApp(svc).fetch;
  });

  beforeEach(async () => {
    calls.length = 0;
    logs.length = 0;
    comments.length = 0;
    useChecks(fakeGitHub(calls, comments));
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
    expect(runs[0]).toMatchObject({ method: 'POST', body: { name: 'Dejaview', status: 'in_progress' } });
    expect(runs.at(-1)!.body).toMatchObject({ status: 'completed', conclusion: 'success', details_url: expect.stringMatching(/^https:\/\/dejaview\.example\.com\/builds\//) });
    expect(runs.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('asks for review on changes, turns green on approval, red on rejection', async () => {
    const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    await send(token, { 'a--one': BLUE, 'a--two': GREY }, { commit: 'aaa0001' });
    const pr = await send(token, { 'a--one': GREEN, 'a--two': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
    let runs = checkCalls('bbb0001');
    expect(runs.map((c) => (c.body as { status: string }).status)).toEqual(['in_progress', 'in_progress', 'completed']);
    expect(runs.at(-1)!.body).toMatchObject({ conclusion: 'action_required', output: { title: '2 visual changes to review' } });
    expect(runs.slice(1).every((c) => c.method === 'PATCH')).toBe(true);

    const [diffA] = (await svc.db.execute(sql`select id from diff where build_id = ${pr.id} order by story_id`)) as unknown as { id: string }[];
    await reviewDiffs(svc, pr.id, [diffA.id], 'rejected', 'sam');
    expect(checkCalls('bbb0001').at(-1)!.body).toMatchObject({ conclusion: 'failure', output: { title: '1 visual change rejected' } });

    await reviewDiffs(svc, pr.id, [diffA.id], 'approved', 'sam');
    await reviewDiffs(svc, pr.id, 'all-pending', 'approved', 'sam');
    runs = checkCalls('bbb0001');
    expect(runs.at(-1)!.body).toMatchObject({ status: 'completed', conclusion: 'success', output: { title: '2 visual changes approved' } });
    expect(runs.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('cancels the check of a build a newer push replaced, which never counts as passing', async () => {
    const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    await send(token, { 'a--one': BLUE }, { commit: 'aaa0001' });
    await send(token, { 'a--one': GREEN }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
    await send(token, { 'a--one': PURPLE }, { commit: 'bbb0002', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
    expect(checkCalls('bbb0001').at(-1)!.body).toMatchObject({ status: 'completed', conclusion: 'cancelled', output: { title: 'Replaced by a newer build' } });
    expect(checkCalls('bbb0002').at(-1)!.body).toMatchObject({ conclusion: 'action_required' });
  });

  it('logs and carries on when the app is not installed on the repository', async () => {
    const { token } = await createProject(svc.db, { name: 'other', repo: 'acme/other' });
    const b = await send(token, { 'a--one': BLUE }, { commit: 'ccc0001' });
    expect(b.status).not.toBe('failed');
    expect(checkCalls()).toHaveLength(0);
    expect(logs.some((l) => l.includes('not installed on acme/other'))).toBe(true);
  });

  describe('pull request comment', () => {
    const commentCalls = () => calls.filter((c) => c.path.includes('/comments'));
    const setup = async () => {
      const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
      await send(token, { 'button--primary': BLUE, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'aaa0001' });
      return token;
    };

    it('lists the changed stories, with a link to each one', async () => {
      const token = await setup();
      const pr = await send(token, { 'button--primary': GREEN, 'button--secondary': GREY, 'card--plain': PURPLE, 'card--new': BLUE }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
      expect(comments).toHaveLength(1);
      const body = comments[0].body;
      expect(comments[0].issue).toBe(7);
      expect(body).toContain('### 🟡 Dejaview: 2 visual changes to review');
      expect(body).toContain('· 1 changed · 1 new · [Open the review]');
      // The stories are folded away, with the blank lines GitHub needs to show the table.
      expect(body).toContain('<details><summary>2 changed stories</summary>\n\n| Story |');
      expect(body.trimEnd().endsWith('</details>')).toBe(true);
      expect(body).toMatch(new RegExp(`\\[button › primary\\]\\(https://dejaview\\.example\\.com/builds/${pr.id}\\?diff=[0-9a-f-]+\\) \\| 100x100 \\| [0-9.]+% \\| 🟡 To review`));
      expect(body).toContain('| New story | 🟡 To review |');
      expect(body).not.toContain('button › secondary');
    });

    it('updates the same comment as people review, and on the next build', async () => {
      const token = await setup();
      const pr = await send(token, { 'button--primary': GREEN, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
      await reviewDiffs(svc, pr.id, 'all-pending', 'approved', 'sam');
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toContain('### ✅ Dejaview: 1 visual change approved');
      expect(comments[0].body).toContain('✅ Approved by sam');

      // A new push: the approval carries over, and the same comment says so.
      const next = await send(token, { 'button--primary': GREEN, 'button--secondary': PURPLE, 'card--plain': PURPLE }, { commit: 'bbb0002', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toContain(`/builds/${next.id}`);
      expect(comments[0].body).toContain('✅ Approved by sam (carried forward)');
      expect(comments[0].body).toContain('🟡 To review');
      expect(commentCalls().filter((c) => c.method === 'POST')).toHaveLength(1);

      // Reviews on the older build do not overwrite the newer build's comment.
      await reviewDiffs(svc, pr.id, 'all-pending', 'pending', 'sam');
      expect(comments[0].body).toContain(`/builds/${next.id}`);
    });

    it('stays quiet when a pull request has no visual changes', async () => {
      const token = await setup();
      await send(token, { 'button--primary': BLUE, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 8, ancestors: ['aaa0001'] });
      expect(comments).toHaveLength(0);
      expect(commentCalls().filter((c) => c.method !== 'GET')).toHaveLength(0);
    });

    it('updates its earlier comment after a restart, and clears it when the changes are gone', async () => {
      const token = await setup();
      await send(token, { 'button--primary': GREEN, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 9, ancestors: ['aaa0001'] });
      comments.unshift({ id: 1, issue: 9, body: 'Looks good to me', performed_via_github_app: { id: 999 } });
      useChecks(fakeGitHub(calls, comments)); // forgets the comment id

      await send(token, { 'button--primary': BLUE, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'bbb0002', branch: 'f', pr: 9, ancestors: ['aaa0001'] });
      expect(comments).toHaveLength(2);
      expect(comments[0].body).toBe('Looks good to me');
      expect(comments[1].body).toContain('### ✅ Dejaview: no visual changes');
    });

    it('updates a comment from before the rename instead of posting another', async () => {
      const token = await setup();
      comments.push({ id: 1, issue: 9, body: '<!-- snapwise:pr-summary -->\n### 🟡 Snapwise: 1 change to review', performed_via_github_app: { id: 12345 } });
      await send(token, { 'button--primary': BLUE, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 9, ancestors: ['aaa0001'] });
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toContain('Dejaview');
    });

    it('logs once and carries on when the app may not comment', async () => {
      useChecks(fakeGitHub(calls, comments, { commentStatus: 403 }));
      const token = await setup();
      const a = await send(token, { 'button--primary': GREEN, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
      await reviewDiffs(svc, a.id, 'all-pending', 'rejected', 'sam');
      expect(logs.filter((l) => l.includes('Pull requests: Read and write'))).toHaveLength(1);
      expect(checkCalls('bbb0001').at(-1)!.body).toMatchObject({ conclusion: 'failure' });
    });

    it('can be turned off', async () => {
      useChecks(fakeGitHub(calls, comments), { comments: false });
      const token = await setup();
      await send(token, { 'button--primary': GREEN, 'button--secondary': GREY, 'card--plain': PURPLE }, { commit: 'bbb0001', branch: 'f', pr: 7, ancestors: ['aaa0001'] });
      expect(commentCalls()).toHaveLength(0);
      expect(checkCalls('bbb0001').length).toBeGreaterThan(0);
    });
  });

  it('accepts the private key as base64', () => {
    const checks = new GitHubChecks(database.db, { appId: '1', privateKey: Buffer.from(pem).toString('base64'), publicUrl: 'x' });
    expect(verifyJwt(checks.appJwt()).iss).toBe('1');
  });
});

describe('commentBodyFor', () => {
  const b = { id: 'b1', number: 3, status: 'changes', error: null } as Build;
  const counts = { ...NO_COUNTS, snapshots: 40, changed: 30, pending: 30 };
  const row = (i: number, title = 'Forms/Input') => ({
    id: `d${i}`, title, name: `State ${String(i).padStart(2, '0')}`, viewport: '1280x800', kind: 'changed' as const,
    changedPercent: 1.5, decision: 'pending' as const, decidedBy: null, autoApproved: false,
  });

  it('escapes Markdown in story names', () => {
    const body = commentBodyFor(b, counts, [row(1, 'A|B [x]*')], 'https://s/builds/b1');
    expect(body).toContain(String.raw`[A\|B \[x\]\* › State 01](https://s/builds/b1?diff=d1)`);
  });

  it(`shows at most ${MAX_ROWS} rows`, () => {
    const body = commentBodyFor(b, counts, Array.from({ length: 30 }, (_, i) => row(i)), 'https://s/builds/b1');
    expect(body.split('\n').filter((l) => l.startsWith('| [')).length).toBe(MAX_ROWS);
    expect(body).toContain('…and 5 more.');
  });
});
