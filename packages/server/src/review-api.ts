import { randomBytes } from 'node:crypto';
import { and, count, desc, eq, lt, ne } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { createProject, hashToken, newToken, projectsForRepo } from './auth.ts';
import { deleteProject } from './cleanup.ts';
import { buildCounts, countsForBuilds, knownIssues, reviewDiffs, reviewIssues, type BuildCounts, type Services } from './builds.ts';
import { build, diff, issue, project, snapshot, type Build, type IssueKind, type Project, type Session } from './db/schema.ts';
import type { SettingsAccess } from './config.ts';
import { HttpError } from './errors.ts';
import { createSession, deleteSession, findSession, type AuthProvider, type Permission, type TokenCipher } from './session.ts';
import { keys } from './storage.ts';
import { projectStats, type Period } from './usage.ts';

export interface ReviewApiOptions {
  auth: AuthProvider;
  cipher: TokenCipher;
  publicUrl: string;
  /** Set Secure on cookies (true when PUBLIC_URL is https). */
  secureCookies?: boolean;
  /** Where to install the GitHub App, for the "New project" page. */
  installUrl?: () => Promise<string | null>;
  /** Who may change a project's settings. Default "write". */
  settingsAccess?: SettingsAccess;
  /** The GitHub App, when it is set up: for the project's connection status. */
  githubApp?: { installedOn(repo: string): Promise<boolean | null>; comments: boolean };
}

type Env = { Variables: { session: Session } };

export const SESSION_COOKIE = 'sw_session';
const STATE_COOKIE = 'sw_oauth_state';

export interface BuildSummary {
  id: string;
  number: number;
  status: Build['status'];
  commitSha: string;
  branch: string;
  prNumber: number | null;
  createdAt: Date;
  completedAt: Date | null;
  counts: BuildCounts;
}

const countsFor = (svc: Services, builds: Build[]) => countsForBuilds(svc.db, builds.map((b) => b.id));

const summary = (b: Build, counts: BuildCounts): BuildSummary => ({
  id: b.id, number: b.number, status: b.status, commitSha: b.commitSha, branch: b.branch, prNumber: b.prNumber,
  createdAt: b.createdAt, completedAt: b.completedAt, counts,
});

const projectView = (p: Project, permission: Permission) => ({
  id: p.id, name: p.name, repo: p.repo, defaultBranch: p.defaultBranch, permission, a11yMode: p.a11yMode, errorsMode: p.errorsMode,
  threshold: p.threshold, minChangedPercent: p.minChangedPercent,
});

const checkMode = z.enum(['off', 'warn', 'fail']);
const settingsBody = z.object({
  a11yMode: checkMode.optional(),
  errorsMode: checkMode.optional(),
  /** Colour difference, 0 to 1, below which a pixel counts as the same. */
  threshold: z.number().min(0).max(1).optional(),
  /** Changes smaller than this percent of the pixels are ignored. */
  minChangedPercent: z.number().min(0).max(100).optional(),
}).refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'Give at least one setting' });

const deleteBody = z.object({ name: z.string() });

/** The checks whose issues the review app shows, by their name in URLs. */
const KINDS = 'a11y|errors';

const issueReviewBody = z.object({
  decision: z.enum(['approved', 'rejected', 'pending']),
  issueIds: z.array(z.string().uuid()).max(10_000).optional(),
  all: z.boolean().optional(),
}).refine((b) => (b.issueIds !== undefined) !== (b.all === true), { message: 'Give exactly one of issueIds or all' });

const newProjectBody = z.object({
  repo: z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, 'must be owner/name'),
  /** Only used with dev sign-in. With GitHub, the branch comes from GitHub. */
  defaultBranch: z.string().trim().min(1).max(250).optional(),
});

const reviewBody = z.object({
  decision: z.enum(['approved', 'rejected', 'pending']),
  diffIds: z.array(z.string().uuid()).max(10_000).optional(),
  all: z.boolean().optional(),
  folder: z.string().min(1).max(500).optional(),
}).refine((b) => [b.diffIds, b.all, b.folder].filter((x) => x !== undefined && x !== false).length === 1, {
  message: 'Give exactly one of diffIds, all or folder',
});

/**
 * A path on this server to go to after sign-in, or "/". Browsers read
 * "/\evil.example" as "//evil.example", another site, so the URL parser decides.
 */
export function localPath(next: string | undefined): string {
  if (!next?.startsWith('/')) return '/';
  try {
    const base = 'http://dejaview.invalid';
    const url = new URL(next, base);
    return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : '/';
  } catch {
    return '/';
  }
}

export function createReviewApi(svc: Services, options: ReviewApiOptions): { auth: Hono; api: Hono<Env> } {
  const { auth: provider, cipher } = options;
  const callbackUrl = `${options.publicUrl}/auth/callback`;
  const cookieBase = { path: '/', httpOnly: true, sameSite: 'Lax' as const, secure: options.secureCookies ?? options.publicUrl.startsWith('https://') };

  // Sign in and out.
  const auth = new Hono();
  auth.get('/login', (c) => {
    const state = randomBytes(16).toString('base64url');
    setCookie(c, STATE_COOKIE, JSON.stringify({ state, next: localPath(c.req.query('next')) }), { ...cookieBase, maxAge: 600 });
    return c.redirect(provider.loginUrl(state, callbackUrl));
  });
  auth.get('/callback', async (c) => {
    const saved = (() => { try { return JSON.parse(getCookie(c, STATE_COOKIE) ?? ''); } catch { return null; } })() as { state: string; next: string } | null;
    deleteCookie(c, STATE_COOKIE, { path: '/' });
    const code = c.req.query('code');
    if (!saved || !code || c.req.query('state') !== saved.state) throw new HttpError(400, 'Sign-in expired or was not started here. Try again.');
    const user = await provider.handleCallback(code, callbackUrl);
    const s = await createSession(svc.db, user, cipher);
    setCookie(c, SESSION_COOKIE, s.id, { ...cookieBase, expires: s.expiresAt });
    return c.redirect(saved.next);
  });
  auth.post('/logout', async (c) => {
    // Like the API's writes: another site cannot sign people out.
    if (c.req.header('x-dejaview') !== '1' && c.req.header('x-snapwise') !== '1') throw new HttpError(403, 'Missing x-dejaview header');
    const id = getCookie(c, SESSION_COOKIE);
    if (id) await deleteSession(svc.db, id);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // JSON API for the review app.
  const api = new Hono<Env>();
  api.use('*', async (c, next) => {
    const s = await findSession(svc.db, getCookie(c, SESSION_COOKIE));
    if (!s) throw new HttpError(401, 'Sign in to continue');
    // Cross-site form posts cannot set this header, so it blocks CSRF on writes.
    // x-snapwise: from pages loaded before the rename.
    if (c.req.method !== 'GET' && c.req.header('x-dejaview') !== '1' && c.req.header('x-snapwise') !== '1') throw new HttpError(403, 'Missing x-dejaview header');
    c.set('session', s);
    await next();
  });

  const loadProject = async (c: Context<Env>, id: string, need: Permission = 'read') => {
    const [p] = await svc.db.select().from(project).where(eq(project.id, id));
    if (!p) throw new HttpError(404, 'Project not found');
    const permission = await provider.permission(c.get('session'), p);
    if (permission === 'none') throw new HttpError(404, 'Project not found');
    if (need === 'write' && permission !== 'write') throw new HttpError(403, 'You need write access to this repository to review');
    return { project: p, permission };
  };
  const loadBuild = async (c: Context<Env>, id: string, need: Permission = 'read') => {
    if (!z.string().uuid().safeParse(id).success) throw new HttpError(404, 'Build not found');
    const [b] = await svc.db.select().from(build).where(eq(build.id, id));
    if (!b) throw new HttpError(404, 'Build not found');
    return { build: b, ...(await loadProject(c, b.projectId, need)) };
  };

  api.get('/me', (c) => {
    const s = c.get('session');
    return c.json({ login: s.userLogin, name: s.userName, avatarUrl: s.avatarUrl, auth: provider.kind });
  });

  api.get('/projects', async (c) => {
    const all = await svc.db.select().from(project).orderBy(project.name);
    const visible = [];
    let hidden = 0;
    for (const p of all) {
      const permission = await provider.permission(c.get('session'), p);
      if (permission === 'none') { hidden++; continue; }
      const [latest] = await svc.db.select().from(build).where(eq(build.projectId, p.id)).orderBy(desc(build.number)).limit(1);
      const counts = latest ? (await countsFor(svc, [latest])).get(latest.id)! : null;
      visible.push({ ...projectView(p, permission), latestBuild: latest ? summary(latest, counts!) : null });
    }
    return c.json({ projects: visible, hidden });
  });

  // Adding a project: pick a repository where the GitHub App is installed.
  api.get('/github/repos', async (c) => {
    if (!provider.repos) return c.json({ mode: 'manual' as const });
    const [repos, installUrl, projects] = await Promise.all([
      provider.repos(c.get('session')),
      options.installUrl?.() ?? null,
      svc.db.select({ id: project.id, repo: project.repo }).from(project),
    ]);
    const byRepo = new Map(projects.filter((p) => p.repo).map((p) => [p.repo!.toLowerCase(), p.id]));
    return c.json({
      mode: 'github' as const,
      installUrl,
      repos: repos.map((r) => ({ ...r, projectId: byRepo.get(r.fullName.toLowerCase()) ?? null })),
    });
  });

  api.post('/projects', async (c) => {
    const input = newProjectBody.parse(await c.req.json().catch(() => ({})));
    let details = { repo: input.repo, defaultBranch: input.defaultBranch ?? 'main', githubRepoId: null as number | null };
    if (provider.repoForNewProject) {
      const r = await provider.repoForNewProject(c.get('session'), input.repo);
      details = { repo: r.fullName, defaultBranch: r.defaultBranch, githubRepoId: r.id };
    }
    const [existing] = await projectsForRepo(svc.db, details.repo);
    if (existing) throw new HttpError(409, `${details.repo} already has a Dejaview project.`, { projectId: existing.id });
    const [sameName] = await svc.db.select({ id: project.id }).from(project).where(eq(project.name, details.repo));
    if (sameName) throw new HttpError(409, `A project called ${details.repo} already exists.`, { projectId: sameName.id });
    const { project: p, token } = await createProject(svc.db, { name: details.repo, ...details });
    console.log(`[projects] ${c.get('session').userLogin} added ${p.repo} (default branch ${p.defaultBranch})`);
    return c.json({ project: projectView(p, 'write'), token }, 201);
  });

  // Who may change settings is the server's choice: SETTINGS_ACCESS.
  const settingsAccess = options.settingsAccess ?? 'write';
  const canEditSettings = async (c: Context<Env>, p: Project, permission: Permission): Promise<boolean> => {
    if (settingsAccess === 'read') return permission !== 'none';
    if (settingsAccess === 'write') return permission === 'write';
    return provider.isAdmin ? provider.isAdmin(c.get('session'), p) : permission === 'write';
  };
  /** Making a new upload token and deleting the project: repository admins, like adding it. */
  const canManage = async (c: Context<Env>, p: Project, permission: Permission): Promise<boolean> =>
    provider.isAdmin ? provider.isAdmin(c.get('session'), p) : permission === 'write';
  const settingsView = async (c: Context<Env>, p: Project, permission: Permission) => ({
    ...projectView(p, permission),
    canEditSettings: await canEditSettings(c, p, permission),
    canManage: await canManage(c, p, permission),
    settingsAccess,
  });
  const needSettings = async (c: Context<Env>, p: Project, permission: Permission) => {
    if (await canEditSettings(c, p, permission)) return;
    const who = settingsAccess === 'admin' ? `admins of ${p.repo ?? p.name}` : `people with write access to ${p.repo ?? p.name}`;
    throw new HttpError(403, `Only ${who} can change its settings.`);
  };
  const needManage = async (c: Context<Env>, p: Project, permission: Permission) => {
    if (!(await canManage(c, p, permission))) throw new HttpError(403, `Only admins of ${p.repo ?? p.name} can do this.`);
  };

  api.get('/projects/:id', async (c) => {
    const { project: p, permission } = await loadProject(c, c.req.param('id'));
    return c.json({ project: await settingsView(c, p, permission) });
  });

  api.patch('/projects/:id', async (c) => {
    const { project: p, permission } = await loadProject(c, c.req.param('id'));
    await needSettings(c, p, permission);
    const input = settingsBody.parse(await c.req.json().catch(() => ({})));
    const [updated] = await svc.db.update(project).set(input).where(eq(project.id, p.id)).returning();
    const changes = Object.entries(input).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join(', ');
    console.log(`[projects] ${c.get('session').userLogin} set ${changes} for ${p.name}`);
    return c.json({ project: await settingsView(c, updated, permission) });
  });

  // How the project is connected: the repository, the GitHub App, and uploads from CI.
  api.get('/projects/:id/connection', async (c) => {
    const { project: p } = await loadProject(c, c.req.param('id'));
    const app = options.githubApp;
    const installed = app && p.repo ? await app.installedOn(p.repo) : null;
    return c.json({
      auth: provider.kind,
      repoUrl: p.repo && provider.repoUrl ? provider.repoUrl(p.repo) : null,
      githubApp: app
        ? { installed, installUrl: installed === false ? await options.installUrl?.() ?? null : null, comments: app.comments }
        : null,
    });
  });

  // Take the default branch from GitHub again, for example after it was renamed.
  api.post('/projects/:id/github-sync', async (c) => {
    const { project: p, permission } = await loadProject(c, c.req.param('id'));
    await needSettings(c, p, permission);
    if (!provider.repoDetails || !p.repo) throw new HttpError(400, 'Only projects linked to a GitHub repository can be updated from GitHub.');
    const repo = await provider.repoDetails(c.get('session'), p.repo);
    // A repository with the same name but another id is not the one this project was made for.
    if (p.githubRepoId != null && repo.id !== p.githubRepoId) {
      throw new HttpError(409, `${p.repo} is not the repository this project was made for (its GitHub id changed). Remove the project and add it again.`);
    }
    const [updated] = await svc.db.update(project)
      .set({ defaultBranch: repo.defaultBranch, githubRepoId: repo.id }).where(eq(project.id, p.id)).returning();
    if (updated.defaultBranch !== p.defaultBranch) {
      console.log(`[projects] ${c.get('session').userLogin} updated ${p.name} from GitHub: default branch ${p.defaultBranch} -> ${updated.defaultBranch}`);
    }
    return c.json({ project: await settingsView(c, updated, permission) });
  });

  // A new upload token. The old one stops working at once.
  api.post('/projects/:id/token', async (c) => {
    const { project: p, permission } = await loadProject(c, c.req.param('id'));
    await needManage(c, p, permission);
    const token = newToken();
    await svc.db.update(project).set({ tokenHash: hashToken(token) }).where(eq(project.id, p.id));
    console.log(`[projects] ${c.get('session').userLogin} made a new upload token for ${p.name}`);
    return c.json({ token });
  });

  api.delete('/projects/:id', async (c) => {
    const { project: p, permission } = await loadProject(c, c.req.param('id'));
    await needManage(c, p, permission);
    const input = deleteBody.parse(await c.req.json().catch(() => ({})));
    if (input.name !== p.name) throw new HttpError(400, `Type the project's name, ${p.name}, to delete it.`);
    await deleteProject(svc, p.id);
    console.log(`[projects] ${c.get('session').userLogin} deleted ${p.name}`);
    return c.json({ ok: true });
  });

  api.get('/projects/:id/builds', async (c) => {
    const { project: p } = await loadProject(c, c.req.param('id'));
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 30)));
    const before = c.req.query('before') ? Number(c.req.query('before')) : undefined;
    const branch = c.req.query('branch');
    const hideSuperseded = c.req.query('superseded') === 'false';
    const rows = await svc.db.select().from(build)
      .where(and(eq(build.projectId, p.id), before ? lt(build.number, before) : undefined, branch ? eq(build.branch, branch) : undefined,
        hideSuperseded ? ne(build.status, 'superseded') : undefined))
      .orderBy(desc(build.number)).limit(limit + 1);
    const page = rows.slice(0, limit);
    const counts = await countsFor(svc, page);
    return c.json({ builds: page.map((b) => summary(b, counts.get(b.id)!)), nextBefore: rows.length > limit ? page.at(-1)!.number : null });
  });

  api.get('/projects/:id/stats', async (c) => {
    const { project: p } = await loadProject(c, c.req.param('id'));
    const period = z.enum(['day', 'week', 'month']).catch('day').parse(c.req.query('period')) as Period;
    return c.json({ stats: await projectStats(svc.db, p.id, period) });
  });

  api.get('/builds/:id', async (c) => {
    const { build: b, project: p, permission } = await loadBuild(c, c.req.param('id'));
    const [base] = b.baseBuildId ? await svc.db.select().from(build).where(eq(build.id, b.baseBuildId)) : [];
    const [newer] = b.supersededBy ? await svc.db.select().from(build).where(eq(build.id, b.supersededBy)) : [];
    return c.json({
      build: { ...summary(b, await buildCounts(svc.db, b)), storybookUrl: b.storybookUrl, storybookHosted: !!b.storybookHostedAt, error: b.error, shardTotal: b.shardTotal, shardsCompleted: b.shardsCompleted.length, a11yMode: b.a11yMode, errorsMode: b.errorsMode },
      base: base ? { id: base.id, number: base.number, commitSha: base.commitSha, branch: base.branch } : null,
      supersededBy: newer ? { id: newer.id, number: newer.number } : null,
      project: projectView(p, permission),
    });
  });

  api.get('/builds/:id/diffs', async (c) => {
    const { build: b } = await loadBuild(c, c.req.param('id'));
    const rows = await svc.db.select().from(diff).where(eq(diff.buildId, b.id)).orderBy(diff.title, diff.name, diff.viewport);
    const url = (key: string | null) => (key ? svc.storage.presignGet(key) : Promise.resolve(null));
    const diffs = await Promise.all(rows.map(async (d) => ({
      id: d.id, storyId: d.storyId, title: d.title, name: d.name, viewport: d.viewport, kind: d.kind,
      changedPercent: d.changedPercent, regions: d.regions, width: d.width, height: d.height,
      decision: d.decision, autoApproved: d.autoApproved, decidedBy: d.decidedBy, decidedAt: d.decidedAt,
      urls: {
        base: await url(d.baseHash ? keys.image(d.baseHash) : null),
        head: await url(d.headHash ? keys.image(d.headHash) : null),
        diff: await url(d.kind === 'changed' && d.compared ? keys.diff(b.id, d.id) : null),
        mask: await url(d.kind === 'changed' && d.compared ? keys.mask(b.id, d.id) : null),
        // Builds made before heatmaps existed have none: the app falls back to the mask.
        heatmap: await url(d.kind === 'changed' && d.compared ? keys.heatmap(b.id, d.id) : null),
      },
    })));
    return c.json({ diffs });
  });

  // Accessibility problems or story errors, with the screenshot each one is on:
  // the new ones (to review or warn about) and, marked known, those the
  // baseline already had.
  api.get(`/builds/:id/:kind{${KINDS}}`, async (c) => {
    const { build: b } = await loadBuild(c, c.req.param('id'));
    const kind = c.req.param('kind') as IssueKind;
    const mode = kind === 'a11y' ? b.a11yMode : b.errorsMode;
    const rows = await svc.db.select().from(issue).where(and(eq(issue.buildId, b.id), eq(issue.kind, kind)))
      .orderBy(issue.title, issue.name, issue.viewport, issue.rule, issue.target);
    const shots = await svc.db.select().from(snapshot).where(eq(snapshot.buildId, b.id));
    const known = knownIssues(kind, mode, shots, rows);
    const shotOf = new Map(shots.map((s) => [`${s.storyId}\u0000${s.viewport}`, s]));
    const urls = new Map<string, string>();
    const used = new Set([...rows, ...known].map((r) => `${r.storyId}\u0000${r.viewport}`));
    for (const s of shots) {
      if (used.has(`${s.storyId}\u0000${s.viewport}`) && !urls.has(s.imageHash)) urls.set(s.imageHash, await svc.storage.presignGet(keys.image(s.imageHash)));
    }
    const image = (r: { storyId: string; viewport: string }) => {
      const shot = shotOf.get(`${r.storyId}\u0000${r.viewport}`);
      return shot ? { url: urls.get(shot.imageHash)!, width: shot.width, height: shot.height } : null;
    };
    const sorted = known.sort((x, y) => [x.title, x.name, x.viewport, x.rule, x.target].join('\u0000').localeCompare([y.title, y.name, y.viewport, y.rule, y.target].join('\u0000')));
    return c.json({
      mode,
      issues: [
        ...rows.map((r) => ({
          id: r.id, storyId: r.storyId, title: r.title, name: r.name, viewport: r.viewport,
          rule: r.rule, impact: r.impact, help: r.help, helpUrl: r.helpUrl, target: r.target, html: r.html, box: r.box,
          blocking: r.blocking, decision: r.decision, autoApproved: r.autoApproved, decidedBy: r.decidedBy, decidedAt: r.decidedAt,
          known: false, image: image(r),
        })),
        ...sorted.map((r, n) => ({
          id: `known-${n}`, storyId: r.storyId, title: r.title, name: r.name, viewport: r.viewport,
          rule: r.rule, impact: r.impact ?? null, help: r.help, helpUrl: r.helpUrl, target: r.target, html: r.html ?? '', box: r.box ?? null,
          blocking: false, decision: 'approved', autoApproved: false, decidedBy: null, decidedAt: null,
          known: true, image: image(r),
        })),
      ],
    });
  });

  api.post(`/builds/:id/:kind{${KINDS}}/review`, async (c) => {
    const { build: b } = await loadBuild(c, c.req.param('id'), 'write');
    const input = issueReviewBody.parse(await c.req.json().catch(() => ({})));
    const kind = c.req.param('kind') as IssueKind;
    const updated = await reviewIssues(svc, b.id, kind, input.issueIds ?? 'all-pending', input.decision, c.get('session').userLogin);
    return c.json({ build: summary(updated, await buildCounts(svc.db, updated)) });
  });

  api.post('/builds/:id/review', async (c) => {
    const { build: b } = await loadBuild(c, c.req.param('id'), 'write');
    const input = reviewBody.parse(await c.req.json().catch(() => ({})));
    const target = input.diffIds ?? (input.folder ? { folder: input.folder } : 'all-pending' as const);
    const updated = await reviewDiffs(svc, b.id, target, input.decision, c.get('session').userLogin);
    return c.json({ build: summary(updated, await buildCounts(svc.db, updated)) });
  });

  return { auth, api };
}
