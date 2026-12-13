import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { z, ZodError } from 'zod';
import { eq } from 'drizzle-orm';
import { projectForGitHubClaims, projectForToken } from './auth.ts';
import {
  addSnapshots, buildCounts, completeShard, createBuild, getBuild, missingImages, type Services,
} from './builds.ts';
import { project, type Project } from './db/schema.ts';
import { HttpError } from './errors.ts';
import { CI_TOKEN_SECONDS, isCiToken, signCiToken, verifyCiToken, type GitHubOidcVerifier } from './oidc.ts';
import { createReviewApi, SESSION_COOKIE, type ReviewApiOptions } from './review-api.ts';
import { hasLinks } from './storage.ts';
import { missingStorybookFiles, saveStorybook, StorybookGrants, storybookFilesBody, storybookRoutes } from './storybook.ts';
import { randomBytes } from 'node:crypto';

/** Largest screenshot the API accepts through its own links. */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

type Env = { Variables: { project: Project } };

const sha = z.string().regex(/^[0-9a-f]{7,64}$/i, 'must be a git SHA');
const hash = z.string().regex(/^[0-9a-f]{64}$/, 'must be a SHA-256 hex string');

const createBuildBody = z.object({
  buildKey: z.string().min(1).max(200),
  commitSha: sha,
  branch: z.string().min(1).max(250),
  prNumber: z.number().int().positive().nullish(),
  ancestors: z.array(sha).max(200).default([]),
  shardTotal: z.number().int().min(1).max(100).default(1),
  storybookUrl: z.string().url().nullish(),
});

const missingBody = z.object({ hashes: z.array(hash).max(50_000) });

const region = z.object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().positive(), height: z.number().int().positive() });
const a11yResult = z.object({
  todo: z.boolean().optional(),
  violations: z.array(z.object({
    rule: z.string().min(1).max(200),
    impact: z.enum(['minor', 'moderate', 'serious', 'critical']).nullable(),
    help: z.string().max(1000),
    helpUrl: z.string().max(1000),
    nodes: z.array(z.object({
      target: z.string().max(2000),
      html: z.string().max(2000),
      box: region.optional(),
    })).max(200),
  })).max(200),
});

const storyErrors = z.array(z.object({
  type: z.enum(['uncaught-error', 'console-error', 'request-failed']),
  message: z.string().min(1).max(2000),
  detail: z.string().max(4000).optional(),
})).max(200);

const snapshotsBody = z.object({
  shard: z.number().int().min(1),
  snapshots: z.array(z.object({
    storyId: z.string().min(1).max(500),
    title: z.string().max(500),
    name: z.string().max(500),
    viewport: z.string().regex(/^\d+x\d+$/),
    hash,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    flaky: z.boolean().default(false),
    a11y: a11yResult.optional(),
    errors: storyErrors.optional(),
  })).max(50_000),
});

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const json = await c.req.json().catch(() => {
    throw new HttpError(400, 'Body must be JSON');
  });
  return schema.parse(json);
}

export interface AppOptions {
  /** Sign-in and the review app's JSON API. Off when not given. */
  review?: ReviewApiOptions;
  /** Built review app (packages/web/dist) to serve at /. */
  webDir?: string;
  /** Token-free uploads from GitHub Actions. Off when not given. */
  oidc?: {
    verifier: GitHubOidcVerifier;
    /** Signs the short-lived upload tokens. */
    secret: string;
    /** Dejaview's public address, for messages. */
    publicUrl: string;
  };
  /**
   * Signs links to hosted Storybooks. Give the same value to every API
   * server. Default: a random key, so links break when the server restarts.
   */
  storybookSecret?: string;
}

export function createApp(svc: Services, options: AppOptions = {}): Hono<Env> {
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message, details: err.details }, err.status);
    if (err instanceof ZodError) return c.json({ error: 'Invalid request', details: err.issues }, 400);
    console.error(err);
    return c.json({ error: 'Internal error' }, 500);
  });

  // Other sites may not show Dejaview in a frame (so nobody can be tricked
  // into clicking Approve), and browsers must trust the content type given.
  app.use('*', async (c, next) => {
    await next();
    // Hosted Storybooks set their own: a sandbox, and the manager shows the preview in a frame.
    if (c.req.path.startsWith('/storybooks/')) return;
    c.header('x-frame-options', 'DENY');
    c.header('content-security-policy', "frame-ancestors 'none'");
    c.header('x-content-type-options', 'nosniff');
  });

  app.get('/health', (c) => c.json({ ok: true }));

  // GitHub Actions trades its ID token for a short-lived upload token, so
  // workflows need no stored secret. Registered before the CI routes, which
  // need a token.
  const oidc = options.oidc;
  app.post('/api/ci/oidc', async (c) => {
    if (!oidc) throw new HttpError(404, 'Token-free uploads are off on this server. Use a project token.');
    const { token } = await body(c, z.object({ token: z.string().min(1).max(10_000) }));
    const claims = await oidc.verifier.verify(token);
    const proj = await projectForGitHubClaims(svc.db, claims, `${oidc.publicUrl}/projects/new`);
    const exp = Math.floor(Date.now() / 1000) + CI_TOKEN_SECONDS;
    const ciToken = signCiToken(oidc.secret, { p: proj.id, exp, sub: claims.sub });
    return c.json({ token: ciToken, expiresAt: new Date(exp * 1000).toISOString(), project: { id: proj.id, name: proj.name } });
  });

  // CI routes: authenticated with the project's token, or an upload token from /api/ci/oidc.
  const ci = new Hono<Env>();
  ci.use('*', async (c, next) => {
    const token = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
    let proj: Project | null = null;
    if (token && isCiToken(token)) {
      const payload = oidc ? verifyCiToken(oidc.secret, token) : null;
      if (!payload) throw new HttpError(401, 'The upload token is invalid or has expired. Run the job again.');
      [proj = null] = await svc.db.select().from(project).where(eq(project.id, payload.p));
    } else if (token) {
      proj = await projectForToken(svc.db, token);
    }
    if (!proj) throw new HttpError(401, 'Missing or invalid project token');
    c.set('project', proj);
    await next();
  });

  ci.post('/builds', async (c) => {
    const input = await body(c, createBuildBody);
    const b = await createBuild(svc, c.get('project'), input);
    return c.json({ build: b }, 201);
  });

  ci.post('/builds/:id/missing', async (c) => {
    const b = await getBuild(svc.db, c.get('project').id, c.req.param('id'));
    const { hashes } = await body(c, missingBody);
    return c.json({ uploads: await missingImages(svc, b.id, hashes) });
  });

  ci.post('/builds/:id/snapshots', async (c) => {
    const b = await getBuild(svc.db, c.get('project').id, c.req.param('id'));
    const input = await body(c, snapshotsBody);
    await addSnapshots(svc, b, input.shard, input.snapshots);
    return c.json({ ok: true, count: input.snapshots.length });
  });

  ci.post('/builds/:id/shards/:shard/complete', async (c) => {
    const b = await completeShard(svc, c.get('project'), c.req.param('id'), Number(c.req.param('shard')));
    return c.json({ build: b });
  });

  ci.get('/builds/:id', async (c) => {
    const b = await getBuild(svc.db, c.get('project').id, c.req.param('id'));
    return c.json({ build: b, counts: await buildCounts(svc.db, b) });
  });

  // Hosted Storybook: the CLI asks which files are missing, uploads them, then registers the list.
  ci.post('/builds/:id/storybook/missing', async (c) => {
    const b = await getBuild(svc.db, c.get('project').id, c.req.param('id'));
    const { files } = await body(c, storybookFilesBody);
    return c.json(await missingStorybookFiles(svc, b, files));
  });

  ci.post('/builds/:id/storybook', async (c) => {
    const b = await getBuild(svc.db, c.get('project').id, c.req.param('id'));
    const { files } = await body(c, storybookFilesBody);
    return c.json({ ok: true, ...(await saveStorybook(svc, b, files)) });
  });

  app.route('/api/ci', ci);

  app.route('/', storybookRoutes(svc, {
    grants: new StorybookGrants(options.storybookSecret ?? randomBytes(32).toString('hex')),
    auth: options.review?.auth,
    sessionCookie: SESSION_COOKIE,
  }));

  // Dejaview's own signed links: for local-folder storage and for proxy mode.
  if (hasLinks(svc.storage)) {
    const storage = svc.storage;
    const keyFrom = (c: Context) => decodeURIComponent(c.req.path.slice('/api/storage/'.length));
    app.put('/api/storage/*', async (c) => {
      const key = keyFrom(c);
      if (!storage.links.verify('put', key, c.req.query('exp'), c.req.query('sig'))) throw new HttpError(403, 'Bad or expired signature');
      if (Number(c.req.header('content-length') ?? 0) > MAX_UPLOAD_BYTES) throw new HttpError(413, 'Image is too large');
      const body = new Uint8Array(await c.req.arrayBuffer());
      if (body.byteLength > MAX_UPLOAD_BYTES) throw new HttpError(413, 'Image is too large');
      await storage.put(key, body, 'image/png');
      return c.body(null, 200);
    });
    app.get('/api/storage/*', async (c) => {
      const key = keyFrom(c);
      if (!storage.links.verify('get', key, c.req.query('exp'), c.req.query('sig'))) throw new HttpError(403, 'Bad or expired signature');
      if (!(await storage.exists(key))) throw new HttpError(404, 'Not found');
      return c.body(new Uint8Array(await storage.get(key)), 200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=3600' });
    });
  }

  if (options.review) {
    const { auth, api } = createReviewApi(svc, options.review);
    app.route('/auth', auth);
    app.route('/api', api);
  }

  // The review app: static files, and index.html for client-side routes.
  if (options.webDir && existsSync(join(options.webDir, 'index.html'))) {
    const webDir = options.webDir;
    const indexHtml = readFileSync(join(webDir, 'index.html'), 'utf8');
    app.use('/assets/*', serveStatic({ root: webDir, onFound: (_p, c) => { c.header('cache-control', 'public, max-age=31536000, immutable'); } }));
    app.get('/favicon.svg', serveStatic({ root: webDir }));
    app.get('*', (c) => {
      if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/auth/') || c.req.path.startsWith('/storybooks/')) throw new HttpError(404, 'Not found');
      return c.html(indexHtml);
    });
  }

  return app;
}
