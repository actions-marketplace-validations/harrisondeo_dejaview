import { and, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from './db/client.ts';
import { build, buildStorybookFile, diff, image, snapshot, storybookFile, usage, type Build } from './db/schema.ts';
import { keys, type Storage } from './storage.ts';

type Tx = Pick<Db, 'insert'>;
export interface UsageDelta { builds?: number; snapshots?: number; imageBytes?: number; diffBytes?: number; storybookBytes?: number }

/** Add to the usage totals of the build's project, branch and day. */
export async function recordUsage(db: Tx, b: Pick<Build, 'projectId' | 'branch' | 'createdAt'>, d: UsageDelta): Promise<void> {
  const row = { builds: d.builds ?? 0, snapshots: d.snapshots ?? 0, imageBytes: d.imageBytes ?? 0, diffBytes: d.diffBytes ?? 0, storybookBytes: d.storybookBytes ?? 0 };
  if (!row.builds && !row.snapshots && !row.imageBytes && !row.diffBytes && !row.storybookBytes) return;
  await db.insert(usage).values({ projectId: b.projectId, day: utcDay(b.createdAt), branch: b.branch, ...row })
    .onConflictDoUpdate({
      target: [usage.projectId, usage.day, usage.branch],
      set: {
        builds: sql`${usage.builds} + ${row.builds}`,
        snapshots: sql`${usage.snapshots} + ${row.snapshots}`,
        imageBytes: sql`${usage.imageBytes} + ${row.imageBytes}`,
        diffBytes: sql`${usage.diffBytes} + ${row.diffBytes}`,
        storybookBytes: sql`${usage.storybookBytes} + ${row.storybookBytes}`,
      },
    });
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export type Period = 'day' | 'week' | 'month';
export interface UsagePoint { start: string; builds: number; snapshots: number; imageBytes: number; diffBytes: number; storybookBytes: number }
export interface BranchUsage { branch: string; builds: number; snapshots: number; imageBytes: number; diffBytes: number; storybookBytes: number }
export interface ProjectStats {
  period: Period;
  from: string;
  to: string;
  series: UsagePoint[];
  branches: BranchUsage[];
  /** What the project keeps in storage now. */
  stored: { builds: number; snapshots: number; images: number; imageBytes: number; diffBytes: number; unsized: number; storybookFiles: number; storybookBytes: number };
}

/** How many periods each view shows, ending with the current one. */
export const PERIODS: Record<Period, number> = { day: 30, week: 12, month: 12 };

/** First day of the period that holds `d`. Weeks start on Monday. */
export function periodStart(d: Date, period: Period): Date {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  if (period === 'week') x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  if (period === 'month') x.setUTCDate(1);
  return x;
}

function addPeriods(d: Date, period: Period, n: number): Date {
  const x = new Date(d);
  if (period === 'day') x.setUTCDate(x.getUTCDate() + n);
  if (period === 'week') x.setUTCDate(x.getUTCDate() + 7 * n);
  if (period === 'month') x.setUTCMonth(x.getUTCMonth() + n);
  return x;
}

const num = (v: unknown) => Number(v ?? 0);

export async function projectStats(db: Db, projectId: string, period: Period, now = new Date()): Promise<ProjectStats> {
  const end = addPeriods(periodStart(now, period), period, 1);
  const start = addPeriods(end, period, -PERIODS[period]);
  const inRange = and(eq(usage.projectId, projectId), gte(usage.day, utcDay(start)), lt(usage.day, utcDay(end)));
  const totals = {
    builds: sql<number>`sum(${usage.builds})`,
    snapshots: sql<number>`sum(${usage.snapshots})`,
    imageBytes: sql<number>`sum(${usage.imageBytes})`,
    diffBytes: sql<number>`sum(${usage.diffBytes})`,
    storybookBytes: sql<number>`sum(${usage.storybookBytes})`,
  };
  // period is one of three fixed words, checked by the API.
  const bucket = sql<string>`to_char(date_trunc('${sql.raw(period)}', ${usage.day}::timestamp), 'YYYY-MM-DD')`;
  const [rows, branchRows, [kept], [imgs], [sb]] = await Promise.all([
    db.select({ start: bucket, ...totals }).from(usage).where(inRange).groupBy(bucket),
    db.select({ branch: usage.branch, ...totals }).from(usage).where(inRange).groupBy(usage.branch),
    db.select({
      builds: sql<number>`count(distinct ${build.id})`,
      snapshots: sql<number>`(select count(*) from ${snapshot} s join ${build} b on b.id = s.build_id where b.project_id = ${projectId})`,
      diffBytes: sql<number>`(select coalesce(sum(d.bytes), 0) from ${diff} d join ${build} b on b.id = d.build_id where b.project_id = ${projectId})`,
    }).from(build).where(eq(build.projectId, projectId)),
    db.select({
      images: sql<number>`count(*)`,
      imageBytes: sql<number>`coalesce(sum(${image.bytes}), 0)`,
      unsized: sql<number>`count(*) filter (where ${image.bytes} is null)`,
    }).from(image).where(sql`${image.hash} in (select s.image_hash from ${snapshot} s join ${build} b on b.id = s.build_id where b.project_id = ${projectId})`),
    // Hosted Storybook files the project's builds use, each counted once.
    db.select({
      files: sql<number>`count(*)`,
      bytes: sql<number>`coalesce(sum(${storybookFile.bytes}), 0)`,
    }).from(storybookFile).where(sql`${storybookFile.hash} in (select f.hash from ${buildStorybookFile} f join ${build} b on b.id = f.build_id where b.project_id = ${projectId})`),
  ]);

  const byStart = new Map(rows.map((r) => [r.start, r]));
  const series: UsagePoint[] = [];
  for (let d = start; d < end; d = addPeriods(d, period, 1)) {
    const r = byStart.get(utcDay(d));
    series.push({ start: utcDay(d), builds: num(r?.builds), snapshots: num(r?.snapshots), imageBytes: num(r?.imageBytes), diffBytes: num(r?.diffBytes), storybookBytes: num(r?.storybookBytes) });
  }
  const branches = branchRows
    .map((r) => ({ branch: r.branch, builds: num(r.builds), snapshots: num(r.snapshots), imageBytes: num(r.imageBytes), diffBytes: num(r.diffBytes), storybookBytes: num(r.storybookBytes) }))
    .sort((a, b) => b.snapshots - a.snapshots || a.branch.localeCompare(b.branch));
  return {
    period, from: utcDay(start), to: utcDay(addPeriods(end, 'day', -1)), series, branches,
    stored: {
      builds: num(kept?.builds), snapshots: num(kept?.snapshots), diffBytes: num(kept?.diffBytes),
      images: num(imgs?.images), imageBytes: num(imgs?.imageBytes), unsized: num(imgs?.unsized),
      storybookFiles: num(sb?.files), storybookBytes: num(sb?.bytes),
    },
  };
}

/**
 * Images and diffs stored before sizes were kept have no size. Look them up
 * in storage, a batch at a time, and add them to the usage of the build that
 * first stored them. Safe to run again: it only touches rows without a size.
 */
export async function fillMissingSizes(svc: { db: Db; storage: Storage }, batch = 200): Promise<number> {
  const { db, storage } = svc;
  let filled = 0;
  for (;;) {
    const imgs = await db.select({ hash: image.hash }).from(image).where(isNull(image.bytes)).limit(batch);
    if (!imgs.length) break;
    const sizes = await Promise.all(imgs.map(async (i) => [i.hash, (await storage.size(keys.image(i.hash))) ?? 0] as const));
    await db.transaction(async (tx) => {
      for (const [hash, bytes] of sizes) {
        const [done] = await tx.update(image).set({ bytes }).where(and(eq(image.hash, hash), isNull(image.bytes))).returning();
        if (!done) continue;
        const [first] = await tx.select({ projectId: build.projectId, branch: build.branch, createdAt: build.createdAt })
          .from(snapshot).innerJoin(build, eq(build.id, snapshot.buildId))
          .where(eq(snapshot.imageHash, hash)).orderBy(build.createdAt).limit(1);
        if (first) await recordUsage(tx, first, { imageBytes: bytes });
      }
    });
    filled += imgs.length;
  }
  for (;;) {
    const ds = await db.select({ id: diff.id, buildId: diff.buildId }).from(diff)
      .where(and(isNull(diff.bytes), eq(diff.compared, true), eq(diff.kind, 'changed'))).limit(batch);
    if (!ds.length) break;
    const sizes = await Promise.all(ds.map(async (d) => {
      const parts = await Promise.all([keys.diff, keys.mask, keys.heatmap].map((k) => storage.size(k(d.buildId, d.id))));
      return [d, parts.reduce<number>((a, n) => a + (n ?? 0), 0)] as const;
    }));
    await db.transaction(async (tx) => {
      for (const [d, bytes] of sizes) {
        const [done] = await tx.update(diff).set({ bytes }).where(and(eq(diff.id, d.id), isNull(diff.bytes))).returning();
        if (!done) continue;
        const [b] = await tx.select().from(build).where(eq(build.id, d.buildId));
        if (b) await recordUsage(tx, b, { diffBytes: bytes });
      }
    });
    filled += ds.length;
  }
  return filled;
}

/** Run `fillMissingSizes` in the background once, after an upgrade. */
export function fillMissingSizesLater(svc: { db: Db; storage: Storage }): void {
  fillMissingSizes(svc)
    .then((n) => { if (n) console.log(`[usage] found the size of ${n} stored files`); })
    .catch((err) => console.error('[usage] could not find stored file sizes:', err));
}
