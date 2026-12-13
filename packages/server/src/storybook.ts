import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { chunks, IMAGE_LOCK, mapLimit, type Services } from './builds.ts';
import { build, buildStorybookFile, project, storybookFile, type Build } from './db/schema.ts';
import { HttpError } from './errors.ts';
import { findSession, type AuthProvider } from './session.ts';
import { keys, type Storage } from './storage.ts';
import { recordUsage } from './usage.ts';

/**
 * Hosted Storybooks: the CLI can upload the Storybook build it captured, and
 * Dejaview serves that exact build at a link of its own.
 *
 * Files are stored once by content hash, like screenshots, so a new build
 * only uploads the files that changed. Each build keeps a list of path → hash.
 *
 * The Storybook runs the project's own code, so it is served sandboxed (CSP
 * `sandbox` without `allow-same-origin`): its scripts run in an opaque origin
 * and cannot use the reviewer's Dejaview session. Its files are reached with
 * a signed grant in the path, since sandboxed pages send no cookies.
 */

/** Most files one Storybook may have. */
export const MAX_STORYBOOK_FILES = 20_000;
/** How long a link to a build's Storybook files works after the viewer opens it. */
export const GRANT_SECONDS = 12 * 3600;

const hash = z.string().regex(/^[0-9a-f]{64}$/, 'must be a SHA-256 hex string');

/** A path inside the Storybook folder: relative, forward slashes, no "." or ".." parts. */
export const storybookPath = z.string().min(1).max(1000).refine(
  (p) => !p.startsWith('/') && !p.includes('\\') && !p.includes('\0') && p.split('/').every((part) => part && part !== '.' && part !== '..'),
  'must be a relative path inside the Storybook folder',
);

export const storybookFilesBody = z.object({
  files: z.array(z.object({ path: storybookPath, hash })).min(1).max(MAX_STORYBOOK_FILES)
    .refine((files) => new Set(files.map((f) => f.path)).size === files.length, 'paths must be unique')
    .refine((files) => files.some((f) => f.path === 'index.html') && files.some((f) => f.path === 'iframe.html'),
      'must be a built Storybook, with index.html and iframe.html'),
});
export type StorybookFiles = z.infer<typeof storybookFilesBody>['files'];

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** Signed grants to a build's Storybook files, carried in the path so relative links keep them. */
export class StorybookGrants {
  constructor(private readonly secret: string) {}

  private sign(buildId: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`storybook\n${buildId}\n${exp}`).digest('base64url');
  }

  create(buildId: string, expiresInSec = GRANT_SECONDS): string {
    const exp = Math.floor(Date.now() / 1000) + expiresInSec;
    return `${exp}.${this.sign(buildId, exp)}`;
  }

  verify(buildId: string, grant: string): boolean {
    const [expText, sig] = grant.split('.');
    const exp = Number(expText);
    if (!sig || !Number.isInteger(exp) || exp < Date.now() / 1000) return false;
    const expected = Buffer.from(this.sign(buildId, exp));
    const given = Buffer.from(sig);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}

/**
 * Links to upload the files the server does not have yet. Marks the stored
 * ones as used now, so cleanup keeps them. Empty when the build already has
 * its Storybook, for example from another shard.
 */
export async function missingStorybookFiles(svc: Services, b: Build, files: StorybookFiles): Promise<{ hosted: boolean; uploads: { hash: string; url: string }[] }> {
  if (b.storybookHostedAt) return { hosted: true, uploads: [] };
  const known = await touchFiles(svc.db, files.map((f) => f.hash));
  const missing = [...new Set(files.map((f) => f.hash))].filter((h) => !known.has(h));
  const uploads = await Promise.all(missing.map(async (h) => ({
    hash: h, url: await svc.storage.presignPut(keys.storybookUpload(b.id, h), 'application/octet-stream'),
  })));
  return { hosted: false, uploads };
}

async function touchFiles(db: Services['db'], hashes: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (const part of chunks([...new Set(hashes)])) {
    const rows = await db.update(storybookFile).set({ lastUsedAt: new Date() }).where(inArray(storybookFile.hash, part)).returning({ hash: storybookFile.hash });
    for (const r of rows) known.add(r.hash);
  }
  return known;
}

/** Move an uploaded file to the shared files if it matches its hash. Returns its size, or null when it does not match or never came. */
async function storeUpload(storage: Storage, buildId: string, h: string): Promise<number | null> {
  const upload = keys.storybookUpload(buildId, h);
  if ((await storage.size(upload)) !== null) {
    const data = await storage.get(upload);
    await storage.delete(upload);
    if (sha256(data) !== h) return null;
    await storage.put(keys.storybookFile(h), data, 'application/octet-stream');
    return data.byteLength;
  }
  // Another build may have stored it since the upload links were made.
  const stored = await storage.size(keys.storybookFile(h));
  if (stored === null) return null;
  return sha256(await storage.get(keys.storybookFile(h))) === h ? stored : null;
}

/**
 * Register a build's Storybook once its files are uploaded. A second call for
 * the same build, as from another shard, changes nothing.
 */
export async function saveStorybook(svc: Services, b: Build, files: StorybookFiles): Promise<{ files: number; newBytes: number }> {
  if (b.storybookHostedAt) return { files: files.length, newBytes: 0 };
  const hashes = [...new Set(files.map((f) => f.hash))];
  const registered = new Set<string>();
  for (const part of chunks(hashes)) {
    for (const r of await svc.db.select({ hash: storybookFile.hash }).from(storybookFile).where(inArray(storybookFile.hash, part))) registered.add(r.hash);
  }
  const sizes = new Map<string, number>();
  const bad: string[] = [];
  await mapLimit(hashes.filter((h) => !registered.has(h)), 8, async (h) => {
    const bytes = await storeUpload(svc.storage, b.id, h);
    if (bytes === null) bad.push(h);
    else sizes.set(h, bytes);
  });
  if (bad.length) {
    throw new HttpError(400, `${bad.length} Storybook files were not uploaded or do not match their hash. Run the upload again.`, { hashes: bad });
  }

  let newBytes = 0;
  await svc.db.transaction(async (tx) => {
    // Shared, like screenshot uploads: cleanup cannot remove a file while a build starts to use it.
    await tx.execute(sql`select pg_advisory_xact_lock_shared(${IMAGE_LOCK})`);
    const [row] = await tx.select({ hostedAt: build.storybookHostedAt }).from(build).where(eq(build.id, b.id)).for('update');
    if (row?.hostedAt) return;
    const known = await touchFiles(tx, hashes);
    const lost = hashes.filter((h) => !known.has(h) && !sizes.has(h));
    if (lost.length) throw new HttpError(400, `${lost.length} Storybook files were removed during the upload. Run the upload again.`);
    for (const part of chunks([...sizes.keys()])) {
      const rows = await tx.insert(storybookFile).values(part.map((h) => ({ hash: h, bytes: sizes.get(h)! })))
        .onConflictDoUpdate({ target: storybookFile.hash, set: { lastUsedAt: sql`now()` } })
        .returning({ bytes: storybookFile.bytes, inserted: sql<boolean>`xmax = 0` });
      for (const r of rows) if (r.inserted) newBytes += r.bytes;
    }
    for (const part of chunks(files)) {
      await tx.insert(buildStorybookFile).values(part.map((f) => ({ buildId: b.id, path: f.path, hash: f.hash }))).onConflictDoNothing();
    }
    await tx.update(build).set({ storybookHostedAt: new Date() }).where(eq(build.id, b.id));
    await recordUsage(tx, b, { storybookBytes: newBytes });
  });
  return { files: files.length, newBytes };
}

/**
 * Remove stored Storybook files that no remaining build uses and that no
 * upload touched since `graceCutoff`. Returns how many went.
 */
export async function cleanupStorybookFiles(svc: { db: Services['db']; storage: Storage }, graceCutoff: Date, dryRun = false): Promise<number> {
  const unused = sql`
    select f.hash from storybook_file f
    where f.last_used_at < ${graceCutoff.toISOString()}
      and not exists (select 1 from build_storybook_file b where b.hash = f.hash)`;
  if (dryRun) {
    const [row] = await svc.db.execute<{ n: string }>(sql`select count(*) as n from (${unused}) u`);
    return Number(row.n);
  }
  let total = 0;
  for (;;) {
    const removed = await svc.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${IMAGE_LOCK})`);
      const rows = await tx.execute<{ hash: string }>(sql`delete from storybook_file where hash in (${unused} limit 500) returning hash`);
      await mapLimit(rows.map((r) => r.hash), 16, (h) => svc.storage.delete(keys.storybookFile(h)));
      return rows.length;
    });
    total += removed;
    if (removed < 500) return total;
  }
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wasm: 'application/wasm',
};

export const contentType = (path: string) => TYPES[path.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream';

/**
 * Headers for every hosted Storybook file. The sandbox keeps the Storybook's
 * scripts away from Dejaview's session. Without allow-same-origin its pages
 * have an opaque origin, so their own module scripts and fetches are
 * cross-origin: allow-origin * lets them load, and no cookies go with them.
 */
export const STORYBOOK_HEADERS: Record<string, string> = {
  'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads',
  'access-control-allow-origin': '*',
  // The grant is in the path: keep it out of requests to other sites.
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

export interface StorybookRoutesOptions {
  grants: StorybookGrants;
  /** Sign-in, for the viewer link. Without it, the viewer link is off. */
  auth?: AuthProvider;
  sessionCookie?: string;
}

/**
 * - GET /storybook/:buildId: the link people share. Checks sign-in and access
 *   to the project, then sends the browser to the files with a fresh grant.
 *   Its query, such as ?path=/story/button--primary, is kept.
 * - GET /storybooks/:buildId/:grant/*: the files.
 */
export function storybookRoutes(svc: Services, options: StorybookRoutesOptions): Hono {
  const app = new Hono();
  const uuid = z.string().uuid();

  const viewer = async (c: Context) => {
    const buildId = c.req.param('buildId')!;
    const { auth } = options;
    if (!auth || !uuid.safeParse(buildId).success) throw new HttpError(404, 'Storybook not found');
    const url = new URL(c.req.url);
    const s = await findSession(svc.db, getCookie(c, options.sessionCookie ?? 'sw_session'));
    if (!s) return c.redirect(`/auth/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    const [row] = await svc.db.select({ build, project }).from(build).innerJoin(project, eq(project.id, build.projectId)).where(eq(build.id, buildId));
    if (!row || (await auth.permission(s, row.project)) === 'none') throw new HttpError(404, 'Storybook not found');
    if (!row.build.storybookHostedAt) throw new HttpError(404, 'This build has no hosted Storybook. Upload it with dejaview upload --storybook-dir.');
    return c.redirect(`/storybooks/${buildId}/${options.grants.create(buildId)}/${url.search}`);
  };
  app.get('/storybook/:buildId', viewer);
  app.get('/storybook/:buildId/', viewer);

  app.get('/storybooks/:buildId/:grant/*', async (c) => {
    const buildId = c.req.param('buildId');
    const grant = c.req.param('grant');
    if (!uuid.safeParse(buildId).success || !options.grants.verify(buildId, grant)) {
      throw new HttpError(403, 'This Storybook link has expired. Open it again from Dejaview.');
    }
    const prefix = `/storybooks/${buildId}/${grant}/`;
    // Without the slash after the grant, the Storybook's relative links would lose it.
    if (!c.req.path.startsWith(prefix)) return c.redirect(`${prefix}${new URL(c.req.url).search}`);
    let path: string;
    try {
      path = decodeURIComponent(c.req.path.slice(prefix.length));
    } catch {
      throw new HttpError(400, 'Bad path');
    }
    if (path === '' || path.endsWith('/')) path += 'index.html';
    const [file] = await svc.db.select({ hash: buildStorybookFile.hash }).from(buildStorybookFile)
      .where(and(eq(buildStorybookFile.buildId, buildId), eq(buildStorybookFile.path, path)));
    if (!file) return c.body('Not found', 404, STORYBOOK_HEADERS);
    const data = await svc.storage.get(keys.storybookFile(file.hash));
    return c.body(new Uint8Array(data), 200, {
      ...STORYBOOK_HEADERS,
      'content-type': contentType(path),
      'cache-control': 'private, max-age=3600',
      etag: `"${file.hash}"`,
    });
  });
  return app;
}
