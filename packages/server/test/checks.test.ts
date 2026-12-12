import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { and, eq, sql } from 'drizzle-orm';
import type { A11yResult, CaptureManifest, StoryError } from '@dejaview/core';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, reviewIssues, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { issue as issueTable, project, type Project, type Session } from '../src/db/schema.ts';
import { InlineQueue } from '../src/queue.ts';
import type { SettingsAccess } from '../src/config.ts';
import { TokenCipher, type AuthProvider, type GitHubUser, type Permission, type RepoChoice } from '../src/session.ts';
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
  /** What GitHub says about the repository now. */
  github = { id: 42, defaultBranch: 'main' };
  async repoDetails(_s: Session, repo: string): Promise<RepoChoice> { return { fullName: repo, private: true, admin: true, ...this.github }; }
}

const contrast = (target = 'button') => ({ rule: 'color-contrast', impact: 'serious' as const, help: 'Elements must meet minimum color contrast ratio thresholds', helpUrl: 'https://dequeuniversity.com/rules/axe/color-contrast', nodes: [{ target, html: '<button>Save</button>', box: { x: 8, y: 8, width: 60, height: 20 } }] });
const headings = { rule: 'heading-order', impact: 'moderate' as const, help: 'Heading levels should only increase by one', helpUrl: 'https://dequeuniversity.com/rules/axe/heading-order', nodes: [{ target: 'h3', html: '<h3>Plan</h3>' }] };

const enabled = await dbReachable();

describe.skipIf(!enabled)('accessibility checks and story errors', () => {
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

  type SendOptions = { commit: string; branch?: string; pr?: number; ancestors?: string[] };
  /** Upload one story, button--primary, with the same pixels every time and the given accessibility result. */
  const send = (a11y: A11yResult | undefined, opts: SendOptions) => sendWith({ a11y }, opts);
  /** The same, with the given story errors. */
  const sendErrors = (errors: StoryError[] | undefined, opts: SendOptions) => sendWith({ errors }, opts);
  const sendWith = async (checks: { a11y?: A11yResult; errors?: StoryError[] }, opts: SendOptions) => {
    const dir = await makeCapture(join(work, `cap-${++n}`), { 'button--primary': BLUE });
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as CaptureManifest;
    if (checks.a11y) manifest.snapshots[0].a11y = checks.a11y;
    if (checks.errors) manifest.snapshots[0].errors = checks.errors;
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
    const result = await upload({ dir, apiUrl: base, token, commitSha: opts.commit, branch: opts.branch ?? 'main', prNumber: opts.pr, ancestors: opts.ancestors ?? [], buildKey: `k-${n}` });
    await queue.idle();
    return result;
  };
  const statusOf = async (id: string) => (await fetch(`${base}/api/ci/builds/${id}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json())) as {
    build: { status: string; a11yMode: string | null; errorsMode: string | null }; counts: Record<string, number>;
  };
  const issuesOf = (buildId: string) => svc.db.select().from(issueTable).where(and(eq(issueTable.buildId, buildId), eq(issueTable.kind, 'a11y')));
  const setMode = (mode: 'off' | 'warn' | 'fail') => svc.db.update(project).set({ a11yMode: mode }).where(eq(project.id, projectId));
  const errorsOf = (buildId: string) => svc.db.select().from(issueTable).where(and(eq(issueTable.buildId, buildId), eq(issueTable.kind, 'errors')));
  const setErrorsMode = (mode: 'off' | 'warn' | 'fail') => svc.db.update(project).set({ errorsMode: mode }).where(eq(project.id, projectId));

  async function signIn(user: string): Promise<string> {
    auth.nextUser = user;
    const login = await fetch(`${base}/auth/login?next=/`, { redirect: 'manual' });
    const stateCookie = login.headers.getSetCookie().find((c) => c.startsWith('sw_oauth_state='))!.split(';')[0];
    const callback = await fetch(login.headers.get('location')!, { redirect: 'manual', headers: { cookie: stateCookie } });
    return callback.headers.getSetCookie().find((c) => c.startsWith('sw_session='))!.split(';')[0];
  }
  const call = (cookie: string, method: string, path: string, body?: unknown) => fetch(`${base}/api${path}`, {
    method, headers: { cookie, 'x-dejaview': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-checks-'));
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
    const reviewed = await reviewIssues(svc, first.id, 'a11y', [issue.id], 'approved', 'alice');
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
    const updated = await reviewIssues(svc, pr.id, 'a11y', 'all-pending', 'rejected', 'alice');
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

  it('lists problems the baseline already had as known, without counting them or failing the build', async () => {
    await setMode('fail');
    await send({ violations: [contrast()] }, { commit: 'aaa0001' });
    const pr = await send({ violations: [contrast(), headings] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    const alice = await signIn('alice');
    const listed = await (await call(alice, 'GET', `/builds/${pr.id}/a11y`)).json() as { issues: { rule: string; known: boolean; blocking: boolean; image: unknown }[] };
    expect(listed.issues.map((i) => [i.rule, i.known, i.blocking])).toEqual([['heading-order', false, true], ['color-contrast', true, false]]);
    expect(listed.issues[1].image).not.toBeNull();
    // Only the new problem needs a decision.
    expect((await statusOf(pr.id)).counts).toMatchObject({ a11yNew: 1, a11yPending: 1 });

    // Nothing new: the build passes, and the known problem is still listed.
    const same = await send({ violations: [contrast()] }, { commit: 'bbb0002', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(same.id)).build.status).toBe('passed');
    const again = await (await call(alice, 'GET', `/builds/${same.id}/a11y`)).json() as { issues: { rule: string; known: boolean }[] };
    expect(again.issues.map((i) => [i.rule, i.known])).toEqual([['color-contrast', true]]);

    // With the check off, nothing is listed.
    await setMode('off');
    const off = await send({ violations: [contrast()] }, { commit: 'bbb0003', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect(((await (await call(alice, 'GET', `/builds/${off.id}/a11y`)).json()) as { issues: unknown[] }).issues).toEqual([]);
  });

  it('lists story errors the baseline already had as known', async () => {
    await sendErrors([{ type: 'console-error', message: 'Old warning' }], { commit: 'aaa0001' });
    const pr = await sendErrors([{ type: 'console-error', message: 'Old warning' }], { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    const alice = await signIn('alice');
    const listed = await (await call(alice, 'GET', `/builds/${pr.id}/errors`)).json() as { issues: { target: string; known: boolean }[] };
    expect(listed.issues).toMatchObject([{ target: 'Old warning', known: true }]);
    expect((await statusOf(pr.id)).counts.errorsNew).toBe(0);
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

  const thrown: StoryError = { type: 'uncaught-error', message: 'TypeError: user is undefined', detail: '    at Card (/assets/Card.js:1:20)' };
  const missing: StoryError = { type: 'request-failed', message: '/images/logo.png', detail: 'HTTP 404 Not Found' };

  it('warns about new story errors by default, and only counts errors the base did not have', async () => {
    const main = await sendErrors([missing], { commit: 'aaa0001' });
    expect((await statusOf(main.id)).build.status).toBe('passed');
    expect((await errorsOf(main.id)).map((i) => [i.rule, i.decidedBy])).toEqual([['request-failed', 'baseline']]);

    const pr = await sendErrors([missing, thrown], { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    const { build, counts } = await statusOf(pr.id);
    expect(build).toMatchObject({ status: 'passed', errorsMode: 'warn' });
    expect(counts).toMatchObject({ errorsNew: 1, errorsWarnings: 1, errorsPending: 0, a11yNew: 0 });
    expect((await errorsOf(pr.id)).map((i) => [i.rule, i.target, i.html, i.blocking])).toEqual([['uncaught-error', thrown.message, thrown.detail, false]]);
  });

  it('needs a decision for new story errors when the project fails on them, apart from accessibility', async () => {
    await setErrorsMode('fail');
    await sendErrors([], { commit: 'aaa0001' });
    const pr = await sendWith({ a11y: { violations: [headings] }, errors: [thrown] }, { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(pr.id)).build.status).toBe('changes');
    expect((await statusOf(pr.id)).counts).toMatchObject({ errorsPending: 1, a11yWarnings: 1, a11yPending: 0 });

    // Accepting accessibility problems does not touch story errors.
    await expect(reviewIssues(svc, pr.id, 'a11y', (await issuesOf(pr.id)).map((i) => i.id), 'approved', 'alice')).rejects.toThrow(/accessibility problems/);
    const accepted = await reviewIssues(svc, pr.id, 'errors', 'all-pending', 'approved', 'alice');
    expect(accepted.status).toBe('approved');

    // After a rebase, the same error in the same story is accepted already; another one is not.
    const again = await sendErrors([thrown], { commit: 'bbb0102', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(again.id)).build.status).toBe('approved');
    expect((await errorsOf(again.id))[0].decidedBy).toBe('alice (carried forward)');
    const other = await sendErrors([thrown, missing], { commit: 'bbb0103', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect((await statusOf(other.id)).counts).toMatchObject({ errorsPending: 1, errorsAccepted: 1 });

    const rejected = await reviewIssues(svc, other.id, 'errors', 'all-pending', 'rejected', 'bob');
    expect(rejected.status).toBe('rejected');
  });

  it('records no story errors when the check is off, and treats errors as new when the base did not collect them', async () => {
    await setErrorsMode('off');
    await sendErrors(undefined, { commit: 'aaa0001' });
    const off = await sendErrors([thrown], { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    expect(await errorsOf(off.id)).toEqual([]);

    await setErrorsMode('fail');
    const on = await sendErrors([thrown], { commit: 'ccc0001', branch: 'other', pr: 8, ancestors: ['aaa0001'] });
    expect((await statusOf(on.id)).counts.errorsPending).toBe(1);
  });

  it('serves story errors and changes their setting', async () => {
    const alice = await signIn('alice');
    const changed = await call(alice, 'PATCH', `/projects/${projectId}`, { errorsMode: 'fail' });
    expect(((await changed.json()) as { project: { errorsMode: string; a11yMode: string } }).project).toMatchObject({ errorsMode: 'fail', a11yMode: 'warn' });
    expect((await call(alice, 'PATCH', `/projects/${projectId}`, {})).status).toBe(400);

    await sendErrors([], { commit: 'aaa0001' });
    const pr = await sendErrors([thrown], { commit: 'bbb0001', branch: 'feature', pr: 7, ancestors: ['aaa0001'] });
    const listed = await (await call(alice, 'GET', `/builds/${pr.id}/errors`)).json() as { mode: string; issues: { id: string; rule: string; target: string; help: string; image: { url: string } | null }[] };
    expect(listed.mode).toBe('fail');
    expect(listed.issues).toMatchObject([{ rule: 'uncaught-error', target: thrown.message, help: 'The story threw an error that nothing caught.' }]);
    expect(listed.issues[0].image).not.toBeNull();
    expect(((await (await call(alice, 'GET', `/builds/${pr.id}/a11y`)).json()) as { issues: unknown[] }).issues).toEqual([]);

    const reviewed = await call(alice, 'POST', `/builds/${pr.id}/errors/review`, { decision: 'approved', all: true });
    expect(((await reviewed.json()) as { build: { status: string } }).build.status).toBe('approved');
  });

  it('changes comparison settings, makes a new upload token, and deletes the project, each for the right people', async () => {
    const [alice, bob] = [await signIn('alice'), await signIn('bob')];
    const view = async (who: string) => ((await (await call(who, 'GET', `/projects/${projectId}`)).json()) as { project: Record<string, unknown> }).project;
    expect(await view(bob)).toMatchObject({ canEditSettings: true, canManage: false, threshold: 0.1, minChangedPercent: 0 });
    expect(await view(alice)).toMatchObject({ canManage: true });

    // Comparison settings: like the other settings.
    expect((await call(bob, 'PATCH', `/projects/${projectId}`, { threshold: 0.2, minChangedPercent: 0.5 })).status).toBe(200);
    expect(await view(bob)).toMatchObject({ threshold: 0.2, minChangedPercent: 0.5 });
    expect((await call(bob, 'PATCH', `/projects/${projectId}`, { threshold: 2 })).status).toBe(400);

    // Dev-style provider without GitHub: no repository link and no app.
    expect(await (await call(bob, 'GET', `/projects/${projectId}/connection`)).json()).toEqual({ auth: 'github', repoUrl: null, githubApp: null });

    // A new token: admins only. The old one stops working.
    expect((await call(bob, 'POST', `/projects/${projectId}/token`)).status).toBe(403);
    const made = await call(alice, 'POST', `/projects/${projectId}/token`);
    const fresh = ((await made.json()) as { token: string }).token;
    expect(fresh).toMatch(/^sw_/);
    const ci = (t: string) => fetch(`${base}/api/ci/builds`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify({ buildKey: 'x', commitSha: 'aaa0001', branch: 'main' }) });
    expect((await ci(token)).status).toBe(401);
    expect((await ci(fresh)).status).toBe(201);

    // Delete: admins only, and only with the project's name typed.
    expect((await call(bob, 'DELETE', `/projects/${projectId}`, { name: 'web' })).status).toBe(403);
    expect((await call(alice, 'DELETE', `/projects/${projectId}`, { name: 'wbe' })).status).toBe(400);
    expect((await call(alice, 'DELETE', `/projects/${projectId}`, { name: 'web' })).status).toBe(200);
    expect((await call(alice, 'GET', `/projects/${projectId}`)).status).toBe(404);
  });

  it('takes the default branch from GitHub again, only for the same repository', async () => {
    const bob = await signIn('bob');
    auth.github = { id: 42, defaultBranch: 'trunk' };
    const synced = await call(bob, 'POST', `/projects/${projectId}/github-sync`);
    expect(((await synced.json()) as { project: { defaultBranch: string } }).project.defaultBranch).toBe('trunk');
    auth.github = { id: 43, defaultBranch: 'main' };
    expect((await call(bob, 'POST', `/projects/${projectId}/github-sync`)).status).toBe(409);
    auth.github = { id: 42, defaultBranch: 'main' };
  });
});
