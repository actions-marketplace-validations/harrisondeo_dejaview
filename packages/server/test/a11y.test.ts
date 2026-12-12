import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { eq, sql } from 'drizzle-orm';
import type { A11yResult, CaptureManifest } from '@snapwise/core';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, reviewA11yIssues, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { a11yIssue, project, type Project, type Session } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import type { SettingsAccess } from '../src/config.ts';
import { TokenCipher, type AuthProvider, type GitHubUser, type Permission } from '../src/session.ts';
import { FsStorage } from '../src/storage.ts';
import { BLUE, DB_URL, dbReachable, makeCapture, resetDatabase } from './helpers.ts';

/** Signs in whoever the code names; permissions and admins come from tables keyed by login. */
class FakeAuth implements AuthProvider {
  readonly kind = 'github' as const;
  perms = new Map<string, Permission>();
  admins = new Set<string>();
  nextUser = 'alice';
  loginUrl(state: string, callbackUrl: string) { return `${callbackUrl}?code=${this.nextUser}&state=${state}`; }
  async handleCallback(code: string): Promise<GitHubUser> { return { login: code, name: code, avatarUrl: null, token: 'gh-token' }; }
  async permission(s: Session, _p: Project): Promise<Permission> { return this.perms.get(s.userLogin) ?? 'none'; }
  async isAdmin(s: Session): Promise<boolean> { return this.admins.has(s.userLogin); }
}

const contrast = (target = 'button') => ({ rule: 'color-contrast', impact: 'serious' as const, help: 'Elements must meet minimum color contrast ratio thresholds', helpUrl: 'https://dequeuniversity.com/rules/axe/color-contrast', nodes: [{ target, html: '<button>Save</button>', box: { x: 8, y: 8, width: 60, height: 20 } }] });
const headings = { rule: 'heading-order', impact: 'moderate' as const, help: 'Heading levels should only increase by one', helpUrl: 'https://dequeuniversity.com/rules/axe/heading-order', nodes: [{ target: 'h3', html: '<h3>Plan</h3>' }] };

const enabled = await dbReachable();

describe.skipIf(!enabled)('accessibility checks', () => {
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
  let handler: (req: Request) => Response | Promise<Response> = () => new Response('starting', { status: 503 });
  /** Serve with the given SETTINGS_ACCESS. */
  const useAccess = (settingsAccess: SettingsAccess) => {
    handler = createApp(svc, { review: { auth, cipher: new TokenCipher('session-secret'), publicUrl: base, settingsAccess } }).fetch;
  };

  /** Upload one story, button--primary, with the same pixels every time and the given accessibility result. */
  const send = async (a11y: A11yResult | undefined, opts: { commit: string; branch?: string; pr?: number; ancestors?: string[] }) => {
    const dir = await makeCapture(join(work, `cap-${++n}`), { 'button--primary': BLUE });
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as CaptureManifest;
    if (a11y) manifest.snapshots[0].a11y = a11y;
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
    const result = await upload({ dir, apiUrl: base, token, commitSha: opts.commit, branch: opts.branch ?? 'main', prNumber: opts.pr, ancestors: opts.ancestors ?? [], buildKey: `k-${n}` });
    await queue.idle();
    return result;
  };
  const statusOf = async (id: string) => (await fetch(`${base}/api/ci/builds/${id}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json())) as {
    build: { status: string; a11yMode: string | null }; counts: Record<string, number>;
  };
  const issuesOf = (buildId: string) => svc.db.select().from(a11yIssue).where(eq(a11yIssue.buildId, buildId));
  const setMode = (mode: 'off' | 'warn' | 'fail') => svc.db.update(project).set({ a11yMode: mode }).where(eq(project.id, projectId));

  async function signIn(user: string): Promise<string> {
    auth.nextUser = user;
    const login = await fetch(`${base}/auth/login?next=/`, { redirect: 'manual' });
    const stateCookie = login.headers.getSetCookie().find((c) => c.startsWith('sw_oauth_state='))!.split(';')[0];
    const callback = await fetch(login.headers.get('location')!, { redirect: 'manual', headers: { cookie: stateCookie } });
    return callback.headers.getSetCookie().find((c) => c.startsWith('sw_session='))!.split(';')[0];
  }
  const call = (cookie: string, method: string, path: string, body?: unknown) => fetch(`${base}/api${path}`, {
    method, headers: { cookie, 'x-snapwise': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-a11y-'));
    await resetDatabase();
    await runMigrations(DB_URL);
    database = connect(DB_URL);
    server = serve({ fetch: (req) => handler(req), port: 0 });
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    svc = { db: database.db, storage: new FsStorage(join(work, 'storage'), base, 'secret'), queue: { enqueueDiff: async () => undefined } };
    queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    useAccess('write');
  });

  beforeEach(async () => {
    await svc.db.execute(sql`truncate project, image, session restart identity cascade`);
    const created = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    token = created.token;
    projectId = created.project.id;
    auth.perms = new Map([['alice', 'write'], ['bob', 'write']]);
    auth.admins = new Set(['alice']);
    useAccess('write');
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('warns about new problems by default, without failing the build', async () => {
    const main = await send({ violations: [contrast()] }, { commit: 'aaa0001' });
    // The first baseline's problems are recorded, accepted, and not counted as new.
    expect((await statusOf(main.id)).build.status).toBe('passed');
    expect((await issuesOf(main.id)).map((i) => [i.rule, i.decidedBy])).toEqual([['color-contrast', 'baseline']]);
    expect((await statusOf(main.id)).counts.a11yNew).toBe(0);

    const pr = await send({ violations: [contrast(), headings] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    const { build, counts } = await statusOf(pr.id);
    expect(build).toMatchObject({ status: 'passed', a11yMode: 'warn' });
    expect(counts).toMatchObject({ a11yNew: 1, a11yWarnings: 1, a11yPending: 0 });
    // Only the problem the base did not have.
    expect((await issuesOf(pr.id)).map((i) => [i.rule, i.target, i.blocking])).toEqual([['heading-order', 'h3', false]]);
  });

  it('needs a decision for new problems when the project fails on them, and carries exact accepts forward', async () => {
    await setMode('fail');
    await send({ violations: [] }, { commit: 'aaa0001' });
    const first = await send({ violations: [contrast()] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(first.id)).build.status).toBe('changes');
    expect((await statusOf(first.id)).counts).toMatchObject({ a11yNew: 1, a11yPending: 1, pending: 0 });

    const [issue] = await issuesOf(first.id);
    const reviewed = await reviewA11yIssues(svc, first.id, [issue.id], 'approved', 'alice');
    expect(reviewed.status).toBe('approved');

    // The next push builds on the accepted one: its problems are the base, so nothing is new.
    const next = await send({ violations: [contrast()] }, { commit: 'bbb0002', branch: 'feature', pr: 7, ancestors: ['bbb0001', 'aaa0001'] });
    expect((await statusOf(next.id)).build.status).toBe('passed');

    // After a rebase the base is main again: the same problem on the same element is accepted already.
    const second = await send({ violations: [contrast()] }, { commit: 'bbb0102', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(second.id)).build.status).toBe('approved');
    expect((await issuesOf(second.id))[0].decidedBy).toBe('alice (carried forward)');

    // The same rule broken by another element is a new problem.
    const third = await send({ violations: [contrast('a.link')] }, { commit: 'bbb0103', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(third.id)).build.status).toBe('changes');

    // Another pull request does not get the accept.
    const other = await send({ violations: [contrast()] }, { commit: 'ccc0001', branch: 'other', pr: 8, ancestors: ['aaa0001'] });
    expect((await statusOf(other.id)).build.status).toBe('changes');
  });

  it('fails the build when a problem is rejected', async () => {
    await setMode('fail');
    await send({ violations: [] }, { commit: 'aaa0001' });
    const pr = await send({ violations: [headings] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    const updated = await reviewA11yIssues(svc, pr.id, 'all-pending', 'rejected', 'alice');
    expect(updated.status).toBe('rejected');
    expect((await statusOf(pr.id)).counts.a11yRejected).toBe(1);
  });

  it('treats problems as new when the base was not checked, and only warns for stories marked "todo"', async () => {
    await setMode('fail');
    await send(undefined, { commit: 'aaa0001' });
    const pr = await send({ violations: [contrast()] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(pr.id)).counts.a11yPending).toBe(1);

    const todo = await send({ violations: [contrast()], todo: true }, { commit: 'ccc0001', branch: 'other', pr: 8, ancestors: ['aaa0001'] });
    expect((await statusOf(todo.id)).build.status).toBe('passed');
    expect((await statusOf(todo.id)).counts).toMatchObject({ a11yWarnings: 1, a11yPending: 0 });
  });

  it('records nothing when the check is off', async () => {
    await setMode('off');
    await send({ violations: [] }, { commit: 'aaa0001' });
    const pr = await send({ violations: [contrast()] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect(await issuesOf(pr.id)).toEqual([]);
    expect((await statusOf(pr.id)).build.status).toBe('passed');
  });

  it('serves problems with their screenshot and reviews them', async () => {
    await setMode('fail');
    await send({ violations: [] }, { commit: 'aaa0001' });
    const pr = await send({ violations: [contrast()] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    const alice = await signIn('alice');

    const listed = await (await call(alice, 'GET', `/builds/${pr.id}/a11y`)).json() as { mode: string; issues: { id: string; rule: string; blocking: boolean; box: unknown; image: { url: string; width: number } | null }[] };
    expect(listed.mode).toBe('fail');
    expect(listed.issues).toHaveLength(1);
    expect(listed.issues[0]).toMatchObject({ rule: 'color-contrast', blocking: true, box: { x: 8, y: 8, width: 60, height: 20 }, image: { width: 120 } });
    expect((await fetch(listed.issues[0].image!.url)).status).toBe(200);

    const reviewed = await call(alice, 'POST', `/builds/${pr.id}/a11y/review`, { decision: 'approved', issueIds: [listed.issues[0].id] });
    expect(reviewed.status).toBe(200);
    expect(((await reviewed.json()) as { build: { status: string } }).build.status).toBe('approved');
    expect((await call(alice, 'POST', `/builds/${pr.id}/a11y/review`, { decision: 'approved' })).status).toBe(400);

  });

  it('lets the server choose who may change settings', async () => {
    auth.perms.set('carol', 'read');
    const [alice, bob, carol] = [await signIn('alice'), await signIn('bob'), await signIn('carol')];
    const canEdit = async (who: string) => ((await (await call(who, 'GET', `/projects/${projectId}`)).json()) as { project: { canEditSettings: boolean } }).project.canEditSettings;
    const change = (who: string, a11yMode: string) => call(who, 'PATCH', `/projects/${projectId}`, { a11yMode });

    // Default: anyone with write access.
    expect([await canEdit(alice), await canEdit(bob), await canEdit(carol)]).toEqual([true, true, false]);
    expect((await change(bob, 'fail')).status).toBe(200);
    expect((await change(carol, 'off')).status).toBe(403);
    expect((await change(bob, 'loud')).status).toBe(400);

    useAccess('admin');
    expect([await canEdit(alice), await canEdit(bob)]).toEqual([true, false]);
    const refused = await change(bob, 'off');
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe('Only admins of acme/web can change its settings.');
    const changed = await change(alice, 'warn');
    expect(((await changed.json()) as { project: { a11yMode: string } }).project.a11yMode).toBe('warn');

    useAccess('read');
    expect(await canEdit(carol)).toBe(true);
    expect((await change(carol, 'off')).status).toBe(200);
  });
});
