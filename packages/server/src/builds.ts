import { and, count, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { compareImages } from '@snapwise/core';
import type { Db } from './db/client.ts';
import { build, diff, image, project, review, snapshot, type Build, type Diff, type Project } from './db/schema.ts';
import { ACCEPTED, selectBaseBuild, statusFromDecisions } from './baseline.ts';
import { HttpError } from './errors.ts';
import { keys, type Storage } from './storage.ts';

export interface Queue {
  enqueueDiff(buildId: string): Promise<void>;
}

/** Told about every status change; the GitHub App plugs in here in phase 4. */
export interface StatusListener {
  (build: Build, counts: BuildCounts): Promise<void> | void;
}

export interface Services {
  db: Db;
  storage: Storage;
  queue: Queue;
  onStatus?: StatusListener;
  /** Parallel image comparisons in the diff job. */
  diffConcurrency?: number;
}

export interface CreateBuildInput {
  buildKey: string;
  commitSha: string;
  branch: string;
  prNumber?: number | null;
  ancestors: string[];
  shardTotal: number;
  storybookUrl?: string | null;
}

export interface SnapshotInput {
  storyId: string;
  title: string;
  name: string;
  viewport: string;
  hash: string;
  width: number;
  height: number;
  flaky: boolean;
}

export interface BuildCounts {
  snapshots: number;
  changed: number;
  new: number;
  removed: number;
  pending: number;
  approved: number;
  rejected: number;
}

const CHUNK = 1000;
const chunks = <T>(items: T[], size = CHUNK): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

const keyOf = (s: { storyId: string; viewport: string }) => `${s.storyId}\u0000${s.viewport}`;

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}

export async function getBuild(db: Db, projectId: string, buildId: string): Promise<Build> {
  const [row] = await db.select().from(build).where(and(eq(build.id, buildId), eq(build.projectId, projectId)));
  if (!row) throw new HttpError(404, 'Build not found');
  return row;
}

/** Create a build, or return the existing one with the same build key (other shards of the same CI run). */
const NO_COUNTS: BuildCounts = { snapshots: 0, changed: 0, new: 0, removed: 0, pending: 0, approved: 0, rejected: 0 };

export async function createBuild(svc: Services, proj: Project, input: CreateBuildInput): Promise<Build> {
  let isNew = false;
  const result = await svc.db.transaction(async (tx) => {
    await tx.select({ id: project.id }).from(project).where(eq(project.id, proj.id)).for('update');
    const [existing] = await tx.select().from(build)
      .where(and(eq(build.projectId, proj.id), eq(build.buildKey, input.buildKey)));
    if (existing) {
      if (existing.commitSha !== input.commitSha || existing.shardTotal !== input.shardTotal) {
        throw new HttpError(409, 'A build with this key exists for a different commit or shard count');
      }
      return existing;
    }
    const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${build.number}), 0) + 1` })
      .from(build).where(eq(build.projectId, proj.id));
    const [created] = await tx.insert(build).values({
      projectId: proj.id,
      number: Number(next),
      buildKey: input.buildKey,
      commitSha: input.commitSha,
      branch: input.branch,
      prNumber: input.prNumber ?? null,
      ancestors: input.ancestors,
      shardTotal: input.shardTotal,
      storybookUrl: input.storybookUrl ?? null,
    }).returning();
    isNew = true;
    return created;
  });
  // The pull request shows the check as soon as CI starts uploading.
  if (isNew) await svc.onStatus?.(result, NO_COUNTS);
  return result;
}

/**
 * Cleanup holds this lock while it removes unused images, and uploads hold it
 * (shared) while they register snapshots, so an image is never removed while
 * a build is starting to use it.
 */
export const IMAGE_LOCK = 0x5357_0001;

/**
 * Hashes the server has never stored, each with a URL to upload it to. Marks
 * the stored ones as used now, so cleanup keeps them.
 */
export async function missingImages(svc: Services, hashes: string[]): Promise<{ hash: string; url: string }[]> {
  const known = await touchImages(svc.db, hashes);
  const missing = [...new Set(hashes)].filter((h) => !known.has(h));
  return Promise.all(missing.map(async (hash) => ({ hash, url: await svc.storage.presignPut(keys.image(hash), 'image/png') })));
}

/** Set "last used" on the stored images among `hashes`, and return which ones are stored. */
async function touchImages(db: Pick<Db, 'update'>, hashes: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (const part of chunks([...new Set(hashes)])) {
    const rows = await db.update(image).set({ lastUsedAt: new Date() }).where(inArray(image.hash, part)).returning({ hash: image.hash });
    for (const r of rows) known.add(r.hash);
  }
  return known;
}

export async function addSnapshots(svc: Services, b: Build, shard: number, items: SnapshotInput[]): Promise<void> {
  if (b.status !== 'uploading') throw new HttpError(409, `Build is ${b.status}, not uploading`);
  if (shard < 1 || shard > b.shardTotal) throw new HttpError(400, `Shard ${shard} is outside 1..${b.shardTotal}`);

  await svc.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(${IMAGE_LOCK})`);
    // Register uploaded images; refuse snapshots whose image never arrived.
    const byHash = new Map(items.map((s) => [s.hash, s]));
    const known = await touchImages(tx, [...byHash.keys()]);
    const unregistered = [...byHash.keys()].filter((h) => !known.has(h));
    const notUploaded: string[] = [];
    await mapLimit(unregistered, 16, async (hash) => {
      if (!(await svc.storage.exists(keys.image(hash)))) notUploaded.push(hash);
    });
    if (notUploaded.length) {
      throw new HttpError(400, `${notUploaded.length} images were not uploaded. Run the upload again.`, { hashes: notUploaded });
    }
    for (const part of chunks(unregistered)) {
      await tx.insert(image)
        .values(part.map((hash) => ({ hash, width: byHash.get(hash)!.width, height: byHash.get(hash)!.height })))
        .onConflictDoUpdate({ target: image.hash, set: { lastUsedAt: sql`now()` } });
    }

    for (const part of chunks(items)) {
      await tx.insert(snapshot).values(part.map((s) => ({
        buildId: b.id, storyId: s.storyId, title: s.title, name: s.name, viewport: s.viewport,
        imageHash: s.hash, width: s.width, height: s.height, flaky: s.flaky,
      }))).onConflictDoUpdate({
        target: [snapshot.buildId, snapshot.storyId, snapshot.viewport],
        set: { imageHash: sql`excluded.image_hash`, width: sql`excluded.width`, height: sql`excluded.height`, flaky: sql`excluded.flaky` },
      });
    }
  });
}

/** Mark a shard done. When the last shard is in, plan the diffs and queue the diff job. */
export async function completeShard(svc: Services, proj: Project, buildId: string, shard: number): Promise<Build> {
  const ready = await svc.db.transaction(async (tx) => {
    const [b] = await tx.select().from(build).where(and(eq(build.id, buildId), eq(build.projectId, proj.id))).for('update');
    if (!b) throw new HttpError(404, 'Build not found');
    if (shard < 1 || shard > b.shardTotal) throw new HttpError(400, `Shard ${shard} is outside 1..${b.shardTotal}`);
    if (b.status !== 'uploading') return null;
    const done = [...new Set([...b.shardsCompleted, shard])].sort((x, y) => x - y);
    const allIn = done.length === b.shardTotal;
    await tx.update(build).set({ shardsCompleted: done, status: allIn ? 'diffing' : 'uploading' }).where(eq(build.id, b.id));
    return allIn ? { ...b, shardsCompleted: done, status: 'diffing' as const } : null;
  });
  if (ready) {
    try {
      await planDiffs(svc, proj, ready);
      await svc.onStatus?.(ready, await buildCounts(svc.db, ready));
      await svc.queue.enqueueDiff(ready.id);
    } catch (err) {
      await failBuild(svc, ready.id, err);
      throw err;
    }
  }
  return getBuild(svc.db, proj.id, buildId);
}

async function failBuild(svc: Services, buildId: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  const [b] = await svc.db.update(build).set({ status: 'failed', error: message, completedAt: new Date() })
    .where(eq(build.id, buildId)).returning();
  if (b) await svc.onStatus?.(b, await buildCounts(svc.db, b));
}

/**
 * Choose the base build and write a diff row for every snapshot that differs
 * from it. Unchanged snapshots (same hash) get no row.
 */
export async function planDiffs(svc: Services, proj: Project, b: Build): Promise<void> {
  const candidates = b.ancestors.length
    ? await svc.db.select({ id: build.id, number: build.number, commitSha: build.commitSha, status: build.status })
      .from(build)
      .where(and(eq(build.projectId, proj.id), inArray(build.commitSha, b.ancestors), inArray(build.status, ACCEPTED)))
    : [];
  const base = selectBaseBuild(b.ancestors, candidates, b.id);
  const isBaseline = !base && b.branch === proj.defaultBranch;

  const head = await svc.db.select().from(snapshot).where(eq(snapshot.buildId, b.id));
  const baseSnaps = base ? await svc.db.select().from(snapshot).where(eq(snapshot.buildId, base.id)) : [];
  const baseByKey = new Map(baseSnaps.map((s) => [keyOf(s), s]));
  const headKeys = new Set(head.map(keyOf));

  type NewDiff = typeof diff.$inferInsert;
  const rows: NewDiff[] = [];
  for (const h of head) {
    const old = baseByKey.get(keyOf(h));
    if (old && old.imageHash === h.imageHash) continue;
    const common = { buildId: b.id, storyId: h.storyId, title: h.title, name: h.name, viewport: h.viewport, headHash: h.imageHash, width: h.width, height: h.height };
    if (old) rows.push({ ...common, kind: 'changed', baseHash: old.imageHash });
    else rows.push({ ...common, kind: 'new', compared: true, ...(isBaseline ? { decision: 'approved', autoApproved: true, decidedBy: 'baseline' } : {}) });
  }
  for (const old of baseSnaps) {
    if (headKeys.has(keyOf(old))) continue;
    rows.push({
      buildId: b.id, storyId: old.storyId, title: old.title, name: old.name, viewport: old.viewport,
      kind: 'removed', baseHash: old.imageHash, width: old.width, height: old.height,
      compared: true, decision: 'approved', autoApproved: true, decidedBy: 'removed',
    });
  }

  await svc.db.transaction(async (tx) => {
    await tx.delete(diff).where(eq(diff.buildId, b.id));
    for (const part of chunks(rows)) await tx.insert(diff).values(part);
    await tx.update(build).set({ baseBuildId: base?.id ?? null }).where(eq(build.id, b.id));
  });
}

/** The diff job: compare changed images, write diff and mask images, carry approvals forward, set the status. */
export async function processBuildDiffs(svc: Services, buildId: string): Promise<void> {
  const [b] = await svc.db.select().from(build).where(eq(build.id, buildId));
  if (!b || b.status !== 'diffing') return;
  const [proj] = await svc.db.select().from(project).where(eq(project.id, b.projectId));
  try {
    const pending = await svc.db.select().from(diff)
      .where(and(eq(diff.buildId, b.id), eq(diff.compared, false), eq(diff.kind, 'changed')));
    await mapLimit(pending, svc.diffConcurrency ?? 4, async (d) => {
      const [baseImg, headImg] = await Promise.all([
        svc.storage.get(keys.image(d.baseHash!)),
        svc.storage.get(keys.image(d.headHash!)),
      ]);
      const result = compareImages(baseImg, headImg, { threshold: proj.threshold, minChangedPercent: proj.minChangedPercent });
      if (!result.changed) {
        await svc.db.delete(diff).where(eq(diff.id, d.id));
        return;
      }
      await Promise.all([
        svc.storage.put(keys.diff(b.id, d.id), result.diffPng, 'image/png'),
        svc.storage.put(keys.mask(b.id, d.id), result.maskPng, 'image/png'),
        svc.storage.put(keys.heatmap(b.id, d.id), result.heatmapPng, 'image/png'),
      ]);
      await svc.db.update(diff).set({
        compared: true, changedPercent: result.changedPercent, regions: result.regions, width: result.width, height: result.height,
      }).where(eq(diff.id, d.id));
    });
    await carryApprovalsForward(svc, proj, b);
    await recomputeStatus(svc, b.id);
  } catch (err) {
    await failBuild(svc, b.id, err);
    throw err;
  }
}

/**
 * Auto-approve a pending diff when the same story and viewport with the same
 * new image was approved before: earlier in the same PR, or (for builds on the
 * default branch, such as after a merge) in any build.
 */
const CARRIED = ' (carried forward)';
const isCarried = (decidedBy: string | null) => !!decidedBy && decidedBy.endsWith(CARRIED);

async function carryApprovalsForward(svc: Services, proj: Project, b: Build): Promise<void> {
  const pending = await svc.db.select().from(diff).where(and(eq(diff.buildId, b.id), eq(diff.decision, 'pending')));
  if (!pending.length) return;
  const scope = b.branch === proj.defaultBranch
    ? undefined
    : b.prNumber != null ? eq(build.prNumber, b.prNumber) : eq(build.branch, b.branch);
  const approve = (d: Diff, who: string | null) => svc.db.update(diff).set({
    // Keep the name of the person who approved, once: "sam (carried forward)".
    decision: 'approved', decidedBy: `${(who ?? 'unknown').replace(CARRIED, '')}${CARRIED}`, decidedAt: new Date(),
  }).where(eq(diff.id, d.id));

  for (const part of chunks(pending, 500)) {
    // Earlier approvals in scope for the same stories, newest first.
    const prior = await svc.db
      .select({ storyId: diff.storyId, viewport: diff.viewport, headHash: diff.headHash, decidedBy: diff.decidedBy, number: build.number })
      .from(diff)
      .innerJoin(build, eq(build.id, diff.buildId))
      .where(and(
        eq(build.projectId, proj.id),
        ne(build.id, b.id),
        eq(diff.decision, 'approved'),
        eq(diff.autoApproved, false),
        inArray(diff.storyId, [...new Set(part.map((d) => d.storyId))]),
        scope,
      ))
      .orderBy(desc(build.number));

    const leftover: Diff[] = [];
    for (const d of part) {
      // Same pixels as an approved screenshot: carry the approval over.
      const exact = prior.find((p) => keyOf(p) === keyOf(d) && p.headHash === d.headHash);
      if (exact) await approve(d, exact.decidedBy);
      else leftover.push(d);
    }

    // Looks the same as the newest screenshot a PERSON approved for this story: carry it
    // over too. CI screenshots can differ by a few pixels of rendering noise between runs;
    // without this, every re-run would ask for the same review again. The test is the same
    // threshold that decides what counts as a change against main. Only a person's own
    // approval is used here, never a carried-over one, so small differences cannot add
    // up over many builds into a change nobody looked at.
    await mapLimit(leftover, svc.diffConcurrency ?? 4, async (d) => {
      const latest = prior.find((p) => keyOf(p) === keyOf(d) && p.headHash && !isCarried(p.decidedBy));
      if (!latest || !d.headHash) return;
      const [approved, current] = await Promise.all([
        svc.storage.get(keys.image(latest.headHash!)),
        svc.storage.get(keys.image(d.headHash)),
      ]);
      const result = compareImages(approved, current, { threshold: proj.threshold, minChangedPercent: proj.minChangedPercent });
      if (!result.changed) await approve(d, latest.decidedBy);
    });
  }
}

export async function buildCounts(db: Db, b: Build): Promise<BuildCounts> {
  const [snaps] = await db.select({ n: count() }).from(snapshot).where(eq(snapshot.buildId, b.id));
  const rows = await db.select({ kind: diff.kind, decision: diff.decision, auto: diff.autoApproved, n: count() })
    .from(diff).where(eq(diff.buildId, b.id)).groupBy(diff.kind, diff.decision, diff.autoApproved);
  const sum = (pred: (r: typeof rows[number]) => boolean) => rows.filter(pred).reduce((acc, r) => acc + Number(r.n), 0);
  return {
    snapshots: Number(snaps.n),
    changed: sum((r) => r.kind === 'changed'),
    new: sum((r) => r.kind === 'new'),
    removed: sum((r) => r.kind === 'removed'),
    pending: sum((r) => r.decision === 'pending'),
    approved: sum((r) => r.decision === 'approved' && !r.auto),
    rejected: sum((r) => r.decision === 'rejected'),
  };
}

/** Set the build's status from its diffs. Tells `onStatus` when it changed, or always with `notify`. */
export async function recomputeStatus(svc: Services, buildId: string, notify = false): Promise<Build> {
  const [b] = await svc.db.select().from(build).where(eq(build.id, buildId));
  const counts = await buildCounts(svc.db, b);
  const status = statusFromDecisions({ pending: counts.pending, approved: counts.approved, rejected: counts.rejected, reviewedChanges: counts.approved });
  if (status === b.status) {
    // The pull request comment lists each decision, so it changes even when the status does not.
    if (notify) await svc.onStatus?.(b, counts);
    return b;
  }
  const [updated] = await svc.db.update(build)
    .set({ status, completedAt: b.completedAt ?? new Date() })
    .where(eq(build.id, b.id)).returning();
  await svc.onStatus?.(updated, counts);
  return updated;
}

const REVIEWABLE = ['changes', 'approved', 'rejected'] as const;

export type ReviewTarget = string[] | 'all-pending' | { folder: string };

/**
 * Approve, reject, or undo (back to pending) diffs of a build. Targets: a list
 * of diff ids, every pending diff, or every pending diff in a Storybook folder
 * (a title and the titles under it).
 */
export async function reviewDiffs(
  svc: Services, buildId: string, diffIds: ReviewTarget, decisionValue: 'approved' | 'rejected' | 'pending', user: string,
): Promise<Build> {
  const [b] = await svc.db.select().from(build).where(eq(build.id, buildId));
  if (!b) throw new HttpError(404, 'Build not found');
  if (!(REVIEWABLE as readonly string[]).includes(b.status)) throw new HttpError(409, `Build is ${b.status}; nothing to review`);
  const target = diffIds === 'all-pending'
    ? and(eq(diff.buildId, b.id), eq(diff.decision, 'pending'))
    : Array.isArray(diffIds)
      ? and(eq(diff.buildId, b.id), inArray(diff.id, diffIds), eq(diff.autoApproved, false))
      : and(eq(diff.buildId, b.id), eq(diff.decision, 'pending'),
        sql`(${diff.title} = ${diffIds.folder} or ${diff.title} like ${diffIds.folder.replace(/[\\%_]/g, '\\$&') + '/%'})`);
  const pendingNow = decisionValue === 'pending';
  const updated: Diff[] = await svc.db.update(diff)
    .set({ decision: decisionValue, decidedBy: pendingNow ? null : user, decidedAt: pendingNow ? null : new Date() })
    .where(target).returning();
  if (Array.isArray(diffIds) && updated.length !== new Set(diffIds).size) {
    throw new HttpError(400, 'Some diffs are not in this build or cannot be reviewed');
  }
  if (updated.length) {
    await svc.db.insert(review).values(updated.map((d) => ({ diffId: d.id, decision: decisionValue, userLogin: user })));
  }
  return recomputeStatus(svc, b.id, updated.length > 0);
}

