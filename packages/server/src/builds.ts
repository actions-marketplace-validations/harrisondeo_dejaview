import { createHash } from 'node:crypto';
import { and, count, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { compareImages, type A11yResult, type StoryError } from '@dejaview/core';
import type { Db } from './db/client.ts';
import { build, diff, image, issue, project, review, snapshot, type Build, type CheckMode, type Diff, type Issue, type IssueKind, type Project, type Snapshot } from './db/schema.ts';
import { ACCEPTED, selectBaseBuild, statusFromDecisions } from './baseline.ts';
import { HttpError } from './errors.ts';
import { keys, type Storage } from './storage.ts';
import { recordUsage } from './usage.ts';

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
  a11y?: A11yResult | null;
  errors?: StoryError[] | null;
}

export interface BuildCounts {
  snapshots: number;
  changed: number;
  new: number;
  removed: number;
  /** Visual changes waiting for review. */
  pending: number;
  approved: number;
  rejected: number;
  /** New accessibility problems, not counting those of a first baseline. */
  a11yNew: number;
  /** New accessibility problems that need a decision and have none yet. */
  a11yPending: number;
  a11yAccepted: number;
  a11yRejected: number;
  /** New accessibility problems that are only warnings. */
  a11yWarnings: number;
  /** The same for new story errors. */
  errorsNew: number;
  errorsPending: number;
  errorsAccepted: number;
  errorsRejected: number;
  errorsWarnings: number;
}

const CHUNK = 1000;
export const chunks = <T>(items: T[], size = CHUNK): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

const keyOf = (s: { storyId: string; viewport: string }) => `${s.storyId}\u0000${s.viewport}`;

export async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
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
export const NO_COUNTS: BuildCounts = {
  snapshots: 0, changed: 0, new: 0, removed: 0, pending: 0, approved: 0, rejected: 0,
  a11yNew: 0, a11yPending: 0, a11yAccepted: 0, a11yRejected: 0, a11yWarnings: 0,
  errorsNew: 0, errorsPending: 0, errorsAccepted: 0, errorsRejected: 0, errorsWarnings: 0,
};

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
/** Links to upload the screenshots the server does not have yet. They go to the build's own upload folder. */
export async function missingImages(svc: Services, buildId: string, hashes: string[]): Promise<{ hash: string; url: string }[]> {
  const known = await touchImages(svc.db, hashes);
  const missing = [...new Set(hashes)].filter((h) => !known.has(h));
  return Promise.all(missing.map(async (hash) => ({ hash, url: await svc.storage.presignPut(keys.upload(buildId, hash), 'image/png') })));
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/**
 * Move a build's uploaded screenshot to the shared images, if its content
 * matches its hash. Returns false when it does not match; the upload is then
 * deleted. A screenshot already in the shared images (from another upload of
 * the same build, or one in progress) is checked the same way.
 */
async function storeUpload(storage: Storage, buildId: string, hash: string): Promise<boolean> {
  const upload = keys.upload(buildId, hash);
  if ((await storage.size(upload)) !== null) {
    const data = await storage.get(upload);
    if (sha256(data) !== hash) {
      await storage.delete(upload);
      return false;
    }
    await storage.put(keys.image(hash), data, 'image/png');
    await storage.delete(upload);
    return true;
  }
  if ((await storage.size(keys.image(hash))) === null) return true; // Not uploaded: the next step says so.
  if (sha256(await storage.get(keys.image(hash))) === hash) return true;
  await storage.delete(keys.image(hash));
  return false;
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

  // Check new uploads against their hash and move them to the shared images.
  // Images not registered yet are not used by any build, so cleanup leaves them alone.
  const hashes = [...new Set(items.map((s) => s.hash))];
  const registered = new Set<string>();
  for (const part of chunks(hashes)) {
    for (const r of await svc.db.select({ hash: image.hash }).from(image).where(inArray(image.hash, part))) registered.add(r.hash);
  }
  const wrong: string[] = [];
  await mapLimit(hashes.filter((h) => !registered.has(h)), 8, async (hash) => {
    if (!(await storeUpload(svc.storage, b.id, hash))) wrong.push(hash);
  });
  if (wrong.length) {
    throw new HttpError(400, `${wrong.length} uploaded images do not match their hash. Run the upload again.`, { hashes: wrong });
  }

  await svc.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(${IMAGE_LOCK})`);
    // Register uploaded images; refuse snapshots whose image never arrived.
    const byHash = new Map(items.map((s) => [s.hash, s]));
    const known = await touchImages(tx, [...byHash.keys()]);
    const unregistered = [...byHash.keys()].filter((h) => !known.has(h));
    const notUploaded: string[] = [];
    const sizes = new Map<string, number>();
    await mapLimit(unregistered, 16, async (hash) => {
      const bytes = await svc.storage.size(keys.image(hash));
      if (bytes === null) notUploaded.push(hash);
      else sizes.set(hash, bytes);
    });
    if (notUploaded.length) {
      throw new HttpError(400, `${notUploaded.length} images were not uploaded. Run the upload again.`, { hashes: notUploaded });
    }
    let newBytes = 0;
    for (const part of chunks(unregistered)) {
      const rows = await tx.insert(image)
        .values(part.map((hash) => ({ hash, width: byHash.get(hash)!.width, height: byHash.get(hash)!.height, bytes: sizes.get(hash)! })))
        .onConflictDoUpdate({ target: image.hash, set: { lastUsedAt: sql`now()` } })
        // xmax is 0 for a row this statement inserted, not one another upload stored first.
        .returning({ bytes: image.bytes, inserted: sql<boolean>`xmax = 0` });
      for (const r of rows) if (r.inserted) newBytes += r.bytes ?? 0;
    }
    await recordUsage(tx, b, { imageBytes: newBytes });

    for (const part of chunks(items)) {
      await tx.insert(snapshot).values(part.map((s) => ({
        buildId: b.id, storyId: s.storyId, title: s.title, name: s.name, viewport: s.viewport,
        imageHash: s.hash, width: s.width, height: s.height, flaky: s.flaky, a11y: s.a11y ?? null, errors: s.errors ?? null,
      }))).onConflictDoUpdate({
        target: [snapshot.buildId, snapshot.storyId, snapshot.viewport],
        set: { imageHash: sql`excluded.image_hash`, width: sql`excluded.width`, height: sql`excluded.height`, flaky: sql`excluded.flaky`, a11y: sql`excluded.a11y`, errors: sql`excluded.errors` },
      });
    }
  });
}

/** Delete what is left in a build's upload folder, such as files no snapshot used. */
export async function deleteUploads(storage: Storage, buildId: string): Promise<void> {
  await mapLimit(await storage.list(keys.uploads(buildId)), 16, (key) => storage.delete(key));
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
    if (allIn) {
      const [{ n }] = await tx.select({ n: count() }).from(snapshot).where(eq(snapshot.buildId, b.id));
      await recordUsage(tx, b, { builds: 1, snapshots: n });
    }
    return allIn ? { ...b, shardsCompleted: done, status: 'diffing' as const } : null;
  });
  if (ready) {
    await deleteUploads(svc.storage, ready.id).catch((err) => console.warn(`[builds] could not clear the upload folder of build ${ready.id}:`, err));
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

  const issues = [...planA11yIssues(proj, b, head, baseByKey, isBaseline), ...planErrorIssues(proj, b, head, baseByKey, isBaseline)];

  await svc.db.transaction(async (tx) => {
    await tx.delete(diff).where(eq(diff.buildId, b.id));
    for (const part of chunks(rows)) await tx.insert(diff).values(part);
    await tx.delete(issue).where(eq(issue.buildId, b.id));
    for (const part of chunks(issues)) await tx.insert(issue).values(part);
    await tx.update(build).set({ baseBuildId: base?.id ?? null, a11yMode: proj.a11yMode, errorsMode: proj.errorsMode }).where(eq(build.id, b.id));
  });
}

/** One problem in a story: a rule and the element that breaks it, or an error type and its message. */
const issueKey = (rule: string, target: string) => `${rule}\u0000${target}`;

/**
 * The accessibility problems a build adds: those on snapshots whose base
 * snapshot did not have the same rule broken by the same element. When the
 * base snapshot was not checked, or there is none (a new story), every
 * problem counts as new, so nothing slips through unseen.
 */
export function planA11yIssues(
  proj: Pick<Project, 'a11yMode'>, b: Pick<Build, 'id'>, head: Snapshot[], baseByKey: Map<string, Snapshot>, isBaseline: boolean,
): NewIssue[] {
  if (proj.a11yMode === 'off') return [];
  const rows: NewIssue[] = [];
  for (const h of head) {
    if (!h.a11y?.violations.length) continue;
    const old = baseByKey.get(keyOf(h))?.a11y;
    const known = new Set(old?.violations.flatMap((v) => v.nodes.map((n) => issueKey(v.rule, n.target))) ?? []);
    const seen = new Set<string>();
    const blocking = proj.a11yMode === 'fail' && !h.a11y.todo;
    for (const v of h.a11y.violations) {
      for (const n of v.nodes) {
        const key = issueKey(v.rule, n.target);
        if (known.has(key) || seen.has(key)) continue;
        seen.add(key);
        rows.push({
          buildId: b.id, kind: 'a11y', storyId: h.storyId, title: h.title, name: h.name, viewport: h.viewport,
          rule: v.rule, impact: v.impact, help: v.help, helpUrl: v.helpUrl, target: n.target, html: n.html, box: n.box ?? null,
          blocking,
          ...(isBaseline ? { decision: 'approved' as const, autoApproved: true, decidedBy: 'baseline' } : {}),
        });
      }
    }
  }
  return rows;
}

type NewIssue = typeof issue.$inferInsert;

/** What each type of story error is, in a sentence. Shown above its errors. */
export const ERROR_HELP: Record<StoryError['type'], string> = {
  'uncaught-error': 'The story threw an error that nothing caught.',
  'console-error': 'The story logged an error to the console.',
  'request-failed': 'A request the story made failed, such as a missing image, font or API call.',
};

/**
 * The story errors a build adds: those its base snapshot did not have (same
 * type and message). Like accessibility, when the base snapshot's errors
 * were not collected, or there is none, every error counts as new.
 */
export function planErrorIssues(
  proj: Pick<Project, 'errorsMode'>, b: Pick<Build, 'id'>, head: Snapshot[], baseByKey: Map<string, Snapshot>, isBaseline: boolean,
): NewIssue[] {
  if (proj.errorsMode === 'off') return [];
  const rows: NewIssue[] = [];
  for (const h of head) {
    if (!h.errors?.length) continue;
    const known = new Set(baseByKey.get(keyOf(h))?.errors?.map((e) => issueKey(e.type, e.message)) ?? []);
    const seen = new Set<string>();
    for (const e of h.errors) {
      const key = issueKey(e.type, e.message);
      if (known.has(key) || seen.has(key)) continue;
      seen.add(key);
      rows.push({
        buildId: b.id, kind: 'errors', storyId: h.storyId, title: h.title, name: h.name, viewport: h.viewport,
        rule: e.type, impact: null, help: ERROR_HELP[e.type] ?? 'Error', helpUrl: '', target: e.message, html: e.detail ?? '', box: null,
        blocking: proj.errorsMode === 'fail',
        ...(isBaseline ? { decision: 'approved' as const, autoApproved: true, decidedBy: 'baseline' } : {}),
      });
    }
  }
  return rows;
}

/**
 * Problems or errors in a build that its baseline already had, so they are
 * not new: shown for reference, never counted and never blocking. These are
 * the build's snapshot results that have no issue row of their own.
 */
export function knownIssues(
  kind: IssueKind, mode: CheckMode | null, head: Snapshot[], rows: Pick<Issue, 'storyId' | 'viewport' | 'rule' | 'target'>[],
): NewIssue[] {
  if (mode === 'off') return [];
  const settings = { a11yMode: mode ?? 'warn', errorsMode: mode ?? 'warn' } as const;
  const all = kind === 'a11y'
    ? planA11yIssues(settings, { id: '' }, head, new Map(), false)
    : planErrorIssues(settings, { id: '' }, head, new Map(), false);
  const rowKey = (r: Pick<Issue, 'storyId' | 'viewport' | 'rule' | 'target'>) => [r.storyId, r.viewport, r.rule, r.target].join('\u0000');
  const have = new Set(rows.map(rowKey));
  return all.filter((r) => !have.has(rowKey(r))).map((r) => ({ ...r, blocking: false }));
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
      const bytes = result.diffPng.length + result.maskPng.length + result.heatmapPng.length;
      await svc.db.transaction(async (tx) => {
        await tx.update(diff).set({
          compared: true, changedPercent: result.changedPercent, regions: result.regions, width: result.width, height: result.height, bytes,
        }).where(eq(diff.id, d.id));
        await recordUsage(tx, b, { diffBytes: bytes });
      });
    });
    await carryApprovalsForward(svc, proj, b);
    await carryIssueAcceptsForward(svc, proj, b);
    const done = await recomputeStatus(svc, b.id);
    await supersedeBuilds(svc, done);
  } catch (err) {
    await failBuild(svc, b.id, err);
    throw err;
  }
}

/** Statuses a newer build of the same branch replaces: nobody needs to finish reviewing them. */
const SUPERSEDABLE = ['changes', 'rejected'] as const;
/** Statuses of a newer build that can replace older ones: it finished comparing. */
const FINISHED = ['passed', 'changes', 'approved', 'rejected'] as const;

/**
 * Mark builds of the same branch that wait for review, or were rejected, as
 * superseded once a newer build of that branch has finished comparing. Older
 * builds than `b` are replaced by `b`; `b` itself is replaced when a newer
 * build finished first. Nothing is approved: approvals carry forward to the
 * newer build as usual, and only the newest build decides the pull request.
 */
export async function supersedeBuilds(svc: Services, b: Build): Promise<void> {
  if (!(FINISHED as readonly string[]).includes(b.status)) return;
  const sameBranch = and(eq(build.projectId, b.projectId), eq(build.branch, b.branch));
  const [newer] = await svc.db.select({ id: build.id }).from(build)
    .where(and(sameBranch, sql`${build.number} > ${b.number}`, inArray(build.status, [...FINISHED])))
    .orderBy(desc(build.number)).limit(1);
  const replaced = await svc.db.update(build).set({ status: 'superseded', supersededBy: newer?.id ?? b.id })
    .where(and(sameBranch, inArray(build.status, [...SUPERSEDABLE]), newer
      ? sql`${build.number} <= ${b.number}`
      : sql`${build.number} < ${b.number}`))
    .returning();
  if (!replaced.length) return;
  // Builds those replaced earlier now point straight at the newest build.
  await svc.db.update(build).set({ supersededBy: newer?.id ?? b.id })
    .where(inArray(build.supersededBy, replaced.map((r) => r.id)));
  const counts = await countsForBuilds(svc.db, replaced.map((r) => r.id));
  for (const r of replaced) await svc.onStatus?.(r, counts.get(r.id)!);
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

/**
 * Accept a pending issue when a person accepted exactly the same one (same
 * check, story, viewport, rule and element or message) before: earlier in the
 * same pull request, or in any build for builds on the default branch. Only
 * exact matches count, and only a person's own decisions.
 */
async function carryIssueAcceptsForward(svc: Services, proj: Project, b: Build): Promise<void> {
  const pending = await svc.db.select().from(issue)
    .where(and(eq(issue.buildId, b.id), eq(issue.decision, 'pending'), eq(issue.blocking, true)));
  if (!pending.length) return;
  const scope = b.branch === proj.defaultBranch
    ? undefined
    : b.prNumber != null ? eq(build.prNumber, b.prNumber) : eq(build.branch, b.branch);
  const full = (i: Pick<Issue, 'kind' | 'storyId' | 'viewport' | 'rule' | 'target'>) => `${i.kind}\u0000${keyOf(i)}\u0000${issueKey(i.rule, i.target)}`;
  for (const part of chunks(pending, 500)) {
    const prior = await svc.db
      .select({ kind: issue.kind, storyId: issue.storyId, viewport: issue.viewport, rule: issue.rule, target: issue.target, decidedBy: issue.decidedBy })
      .from(issue)
      .innerJoin(build, eq(build.id, issue.buildId))
      .where(and(
        eq(build.projectId, proj.id),
        ne(build.id, b.id),
        eq(issue.decision, 'approved'),
        eq(issue.autoApproved, false),
        inArray(issue.storyId, [...new Set(part.map((i) => i.storyId))]),
        scope,
      ))
      .orderBy(desc(build.number));
    const byKey = new Map<string, string | null>();
    for (const p of prior) if (!byKey.has(full(p))) byKey.set(full(p), p.decidedBy);
    for (const i of part) {
      if (!byKey.has(full(i))) continue;
      const who = byKey.get(full(i)) ?? 'unknown';
      await svc.db.update(issue).set({
        decision: 'approved', decidedBy: `${who.replace(CARRIED, '')}${CARRIED}`, decidedAt: new Date(),
      }).where(eq(issue.id, i.id));
    }
  }
}

/** Counts for many builds at once. */
export async function countsForBuilds(db: Db, ids: string[]): Promise<Map<string, BuildCounts>> {
  const out = new Map<string, BuildCounts>(ids.map((id) => [id, { ...NO_COUNTS }]));
  if (!ids.length) return out;
  const snaps = await db.select({ buildId: snapshot.buildId, n: count() }).from(snapshot)
    .where(inArray(snapshot.buildId, ids)).groupBy(snapshot.buildId);
  for (const r of snaps) out.get(r.buildId)!.snapshots = Number(r.n);
  const diffs = await db.select({ buildId: diff.buildId, kind: diff.kind, decision: diff.decision, auto: diff.autoApproved, n: count() })
    .from(diff).where(inArray(diff.buildId, ids)).groupBy(diff.buildId, diff.kind, diff.decision, diff.autoApproved);
  for (const r of diffs) {
    const c = out.get(r.buildId)!;
    const n = Number(r.n);
    c[r.kind] += n;
    if (r.decision === 'pending') c.pending += n;
    else if (r.decision === 'rejected') c.rejected += n;
    else if (!r.auto) c.approved += n;
  }
  const issues = await db.select({ buildId: issue.buildId, kind: issue.kind, blocking: issue.blocking, decision: issue.decision, auto: issue.autoApproved, n: count() })
    .from(issue).where(inArray(issue.buildId, ids)).groupBy(issue.buildId, issue.kind, issue.blocking, issue.decision, issue.autoApproved);
  for (const r of issues) {
    if (r.auto) continue;
    const c = out.get(r.buildId)!;
    const n = Number(r.n);
    const k = r.kind;
    c[`${k}New`] += n;
    if (!r.blocking) c[`${k}Warnings`] += n;
    else if (r.decision === 'pending') c[`${k}Pending`] += n;
    else if (r.decision === 'rejected') c[`${k}Rejected`] += n;
    else c[`${k}Accepted`] += n;
  }
  return out;
}

export async function buildCounts(db: Db, b: Build): Promise<BuildCounts> {
  return (await countsForBuilds(db, [b.id])).get(b.id)!;
}

/** Set the build's status from its diffs. Tells `onStatus` when it changed, or always with `notify`. */
export async function recomputeStatus(svc: Services, buildId: string, notify = false): Promise<Build> {
  const [b] = await svc.db.select().from(build).where(eq(build.id, buildId));
  if (b.status === 'superseded') return b;
  const counts = await buildCounts(svc.db, b);
  // Accessibility problems and story errors that need a decision count like visual changes.
  const accepted = counts.approved + counts.a11yAccepted + counts.errorsAccepted;
  const status = statusFromDecisions({
    pending: counts.pending + counts.a11yPending + counts.errorsPending,
    approved: accepted,
    rejected: counts.rejected + counts.a11yRejected + counts.errorsRejected,
    reviewedChanges: accepted,
  });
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


export type IssueReviewTarget = string[] | 'all-pending';

/**
 * Accept, reject, or undo (back to pending) new issues of one check in a
 * build. Only issues that need a decision can be reviewed: warnings and a
 * first baseline's issues cannot.
 */
export async function reviewIssues(
  svc: Services, buildId: string, kind: IssueKind, target: IssueReviewTarget, decisionValue: 'approved' | 'rejected' | 'pending', user: string,
): Promise<Build> {
  const [b] = await svc.db.select().from(build).where(eq(build.id, buildId));
  if (!b) throw new HttpError(404, 'Build not found');
  if (!(REVIEWABLE as readonly string[]).includes(b.status)) throw new HttpError(409, `Build is ${b.status}; nothing to review`);
  const reviewable = and(eq(issue.buildId, b.id), eq(issue.kind, kind), eq(issue.blocking, true), eq(issue.autoApproved, false));
  const where = target === 'all-pending'
    ? and(reviewable, eq(issue.decision, 'pending'))
    : and(reviewable, inArray(issue.id, target));
  const pendingNow = decisionValue === 'pending';
  const updated = await svc.db.update(issue)
    .set({ decision: decisionValue, decidedBy: pendingNow ? null : user, decidedAt: pendingNow ? null : new Date() })
    .where(where).returning({ id: issue.id });
  if (Array.isArray(target) && updated.length !== new Set(target).size) {
    throw new HttpError(400, `Some ${kind === 'a11y' ? 'accessibility problems' : 'story errors'} are not in this build or cannot be reviewed`);
  }
  return recomputeStatus(svc, b.id, updated.length > 0);
}
