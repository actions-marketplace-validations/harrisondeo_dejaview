import { and, eq, isNotNull, lt, sql } from 'drizzle-orm';
import type { Db } from './db/client.ts';
import { build, diff, project } from './db/schema.ts';
import { deleteUploads, IMAGE_LOCK } from './builds.ts';
import { keys, type Storage } from './storage.ts';
import { cleanupStorybookFiles } from './storybook.ts';

export interface CleanupOptions {
  /** Remove builds older than this many days. */
  retentionDays: number;
  /** Keep images that a build used within this many hours, even when nothing points to them. */
  imageGraceHours?: number;
  /** Only count what would be removed. */
  dryRun?: boolean;
  now?: Date;
}

export interface CleanupResult {
  builds: number;
  /** Diff, mask and heatmap images of removed builds. */
  diffImages: number;
  /** Screenshots that no remaining build uses. */
  images: number;
  /** Hosted Storybook files that no remaining build uses. */
  storybookFiles: number;
}

const BATCH = 500;
const DELETE_CONCURRENCY = 16;

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}

/**
 * Builds that cleanup must keep, whatever their age:
 * - the newest accepted build on each project's default branch: the baseline
 *   new pull requests compare with;
 * - the base build of every build newer than the cutoff, so a branch that
 *   started from an older commit keeps the baseline it compares with.
 */
export async function protectedBuilds(db: Db, cutoff: Date): Promise<Set<string>> {
  const baselines = await db.execute<{ id: string }>(sql`
    select distinct on (b.project_id) b.id
    from build b join project p on p.id = b.project_id
    where b.branch = p.default_branch and b.status in ('passed', 'approved')
    order by b.project_id, b.number desc`);
  const keep = new Set(baselines.map((r) => r.id));
  const withBase = await db.select({ id: build.id, baseBuildId: build.baseBuildId, createdAt: build.createdAt })
    .from(build).where(isNotNull(build.baseBuildId));
  for (const b of withBase) {
    if (b.createdAt >= cutoff) keep.add(b.baseBuildId!);
  }
  return keep;
}

/** Delete the diff, mask and heatmap images of a build. Its screenshots are shared, and go in the next cleanup. */
async function deleteBuildFiles(svc: { db: Db; storage: Storage }, buildId: string): Promise<number> {
  const diffs = await svc.db.select({ id: diff.id }).from(diff).where(and(eq(diff.buildId, buildId), eq(diff.kind, 'changed')));
  const objects = diffs.flatMap((d) => [keys.diff(buildId, d.id), keys.mask(buildId, d.id), keys.heatmap(buildId, d.id)]);
  await mapLimit(objects, DELETE_CONCURRENCY, (key) => svc.storage.delete(key));
  await deleteUploads(svc.storage, buildId);
  return objects.length;
}

/**
 * Delete a project with all its builds and reviews. Screenshots no other
 * project uses go in the next cleanup.
 */
export async function deleteProject(svc: { db: Db; storage: Storage }, projectId: string): Promise<void> {
  const builds = await svc.db.select({ id: build.id }).from(build).where(eq(build.projectId, projectId));
  // Files first, then the rows: if storage fails, the project is still there to try again.
  for (const b of builds) await deleteBuildFiles(svc, b.id);
  await svc.db.delete(project).where(eq(project.id, projectId));
}

/**
 * Remove old builds and the images nobody needs any more.
 *
 * 1. Builds older than `retentionDays` go, with their diff images, except the
 *    ones `protectedBuilds` keeps.
 * 2. Screenshots go when no remaining build or diff points to them and no
 *    upload used them in the last `imageGraceHours`. Screenshots are shared
 *    between builds, so an image that a newer build still uses always stays.
 */
export async function cleanup(svc: { db: Db; storage: Storage }, options: CleanupOptions): Promise<CleanupResult> {
  const { db, storage } = svc;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - options.retentionDays * 86_400_000);
  const graceCutoff = new Date(now.getTime() - (options.imageGraceHours ?? 24) * 3_600_000);
  const result: CleanupResult = { builds: 0, diffImages: 0, images: 0, storybookFiles: 0 };

  const keep = await protectedBuilds(db, cutoff);
  const old = (await db.select({ id: build.id }).from(build).where(lt(build.createdAt, cutoff)))
    .filter((b) => !keep.has(b.id));

  // 1. Old builds. Storage first, then the row: if storage fails, the next run tries again.
  for (const b of old) {
    const diffs = await db.select({ id: diff.id }).from(diff)
      .where(and(eq(diff.buildId, b.id), eq(diff.kind, 'changed')));
    const objects = diffs.flatMap((d) => [keys.diff(b.id, d.id), keys.mask(b.id, d.id), keys.heatmap(b.id, d.id)]);
    result.builds++;
    result.diffImages += objects.length;
    if (options.dryRun) continue;
    await mapLimit(objects, DELETE_CONCURRENCY, (key) => storage.delete(key));
    await deleteUploads(storage, b.id);
    await db.delete(build).where(eq(build.id, b.id));
  }

  // 2. Screenshots nobody uses.
  const unused = sql`
    select i.hash from image i
    where i.last_used_at < ${graceCutoff.toISOString()}
      and not exists (select 1 from snapshot s where s.image_hash = i.hash)
      and not exists (select 1 from diff d where d.base_hash = i.hash)
      and not exists (select 1 from diff d where d.head_hash = i.hash)`;

  // 3. Hosted Storybook files nobody uses: same rules as screenshots.
  result.storybookFiles = await cleanupStorybookFiles(svc, graceCutoff, options.dryRun);

  if (options.dryRun) {
    const [row] = await db.execute<{ n: string }>(sql`select count(*) as n from (${unused}) u`);
    result.images = Number(row.n);
    return result;
  }

  for (;;) {
    // The lock stops an upload from starting to use an image while it is being removed.
    const removed = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${IMAGE_LOCK})`);
      const rows = await tx.execute<{ hash: string }>(sql`
        delete from image where hash in (${unused} limit ${BATCH}) returning hash`);
      const hashes = rows.map((r) => r.hash);
      await mapLimit(hashes, DELETE_CONCURRENCY, (hash) => storage.delete(keys.image(hash)));
      return hashes.length;
    });
    result.images += removed;
    if (removed < BATCH) break;
  }
  return result;
}

/** Run cleanup now and then every `everyHours` hours. Errors are logged, never thrown. */
export function scheduleCleanup(svc: { db: Db; storage: Storage }, retentionDays: number, everyHours = 24): () => void {
  if (retentionDays <= 0) {
    console.log('Cleanup is off (RETENTION_DAYS=0): builds and screenshots are kept forever.');
    return () => undefined;
  }
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await cleanup(svc, { retentionDays });
      if (r.builds || r.images || r.storybookFiles) {
        console.log(`[cleanup] removed ${r.builds} builds older than ${retentionDays} days, ${r.images} unused screenshots, ${r.diffImages} diff images and ${r.storybookFiles} Storybook files`);
      }
    } catch (err) {
      console.error('[cleanup] failed:', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, everyHours * 3_600_000);
  first.unref();
  timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
