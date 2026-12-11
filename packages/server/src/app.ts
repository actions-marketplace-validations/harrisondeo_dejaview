import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { z, ZodError } from 'zod';
import { projectForToken } from './auth.ts';
import {
  addSnapshots, buildCounts, completeShard, createBuild, getBuild, missingImages, type Services,
} from './builds.ts';
import type { Project } from './db/schema.ts';
import { HttpError } from './errors.ts';
import { createReviewApi, type ReviewApiOptions } from './review-api.ts';
import { FsStorage } from './storage.ts';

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
}

export function createApp(svc: Services, options: AppOptions = {}): Hono<Env> {
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message, details: err.details }, err.status);
    if (err instanceof ZodError) return c.json({ error: 'Invalid request', details: err.issues }, 400);
    console.error(err);
    return c.json({ error: 'Internal error' }, 500);
  });

  app.get('/health', (c) => c.json({ ok: true }));

  // CI routes: authenticated with the project's token.
  const ci = new Hono<Env>();
  ci.use('*', async (c, next) => {
    const token = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
    const proj = token ? await projectForToken(svc.db, token) : null;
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
    await getBuild(svc.db, c.get('project').id, c.req.param('id'));
    const { hashes } = await body(c, missingBody);
    return c.json({ uploads: await missingImages(svc, hashes) });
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

  app.route('/api/ci', ci);

  // Local storage: stands in for S3 presigned URLs in development and tests.
  if (svc.storage instanceof FsStorage) {
    const storage = svc.storage;
    const keyFrom = (c: Context) => decodeURIComponent(c.req.path.slice('/api/local-storage/'.length));
    app.put('/api/local-storage/*', async (c) => {
      const key = keyFrom(c);
      if (!storage.verify('put', key, c.req.query('exp'), c.req.query('sig'))) throw new HttpError(403, 'Bad or expired signature');
      await storage.put(key, new Uint8Array(await c.req.arrayBuffer()));
      return c.body(null, 200);
    });
    app.get('/api/local-storage/*', async (c) => {
      const key = keyFrom(c);
      if (!storage.verify('get', key, c.req.query('exp'), c.req.query('sig'))) throw new HttpError(403, 'Bad or expired signature');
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
      if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/auth/')) throw new HttpError(404, 'Not found');
      return c.html(indexHtml);
    });
  }

  return app;
}
