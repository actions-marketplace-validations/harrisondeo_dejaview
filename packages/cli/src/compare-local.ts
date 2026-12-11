import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareImages, type CaptureManifest, type DiffKind, type Region, type SnapshotRecord } from '@snapwise/core';
import { snapshotKey } from './capture.ts';
import { renderReport } from './report.ts';

export interface CompareLocalOptions {
  baseDir: string;
  headDir: string;
  outDir: string;
  threshold?: number;
  minChangedPercent?: number;
  log?: (msg: string) => void;
}

export interface ReportEntry {
  key: string;
  storyId: string;
  title: string;
  name: string;
  viewport: string;
  kind: DiffKind;
  changedPercent: number;
  regions: Region[];
  width: number;
  height: number;
  flaky: boolean;
  base?: string;
  head?: string;
  diff?: string;
  mask?: string;
}

export interface CompareSummary {
  total: number;
  unchanged: number;
  changed: number;
  new: number;
  removed: number;
  entries: ReportEntry[];
}

async function readManifest(dir: string): Promise<CaptureManifest> {
  return JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as CaptureManifest;
}

function byKey(snapshots: SnapshotRecord[]): Map<string, SnapshotRecord> {
  return new Map(snapshots.map((s) => [snapshotKey(s.storyId, s.viewport), s]));
}

export async function compareLocal(options: CompareLocalOptions): Promise<CompareSummary> {
  const log = options.log ?? (() => undefined);
  const [baseManifest, headManifest] = await Promise.all([readManifest(options.baseDir), readManifest(options.headDir)]);
  const base = byKey(baseManifest.snapshots);
  const head = byKey(headManifest.snapshots);
  const keys = [...new Set([...base.keys(), ...head.keys()])].sort();
  for (const sub of ['base', 'head', 'diff', 'mask']) await mkdir(join(options.outDir, sub), { recursive: true });

  const entries: ReportEntry[] = [];
  for (const key of keys) {
    const b = base.get(key);
    const h = head.get(key);
    const meta = (h ?? b)!;
    const entry: ReportEntry = {
      key, storyId: meta.storyId, title: meta.title, name: meta.name, viewport: meta.viewport,
      kind: 'unchanged', changedPercent: 0, regions: [],
      width: meta.width, height: meta.height, flaky: h?.flaky ?? false,
    };

    if (b && h && b.hash !== h.hash) {
      const result = compareImages(
        await readFile(join(options.baseDir, b.file)),
        await readFile(join(options.headDir, h.file)),
        { threshold: options.threshold, minChangedPercent: options.minChangedPercent },
      );
      if (result.changed) {
        entry.kind = 'changed';
        entry.changedPercent = result.changedPercent;
        entry.regions = result.regions;
        entry.width = result.width;
        entry.height = result.height;
        entry.diff = `diff/${key}.png`;
        entry.mask = `mask/${key}.png`;
        await writeFile(join(options.outDir, entry.diff), result.diffPng);
        await writeFile(join(options.outDir, entry.mask), result.maskPng);
      }
    } else if (!b) {
      entry.kind = 'new';
    } else if (!h) {
      entry.kind = 'removed';
    }

    if (entry.kind !== 'unchanged') {
      if (b) { entry.base = `base/${key}.png`; await copyFile(join(options.baseDir, b.file), join(options.outDir, entry.base)); }
      if (h) { entry.head = `head/${key}.png`; await copyFile(join(options.headDir, h.file), join(options.outDir, entry.head)); }
    }
    entries.push(entry);
  }

  const count = (k: DiffKind) => entries.filter((e) => e.kind === k).length;
  const summary: CompareSummary = {
    total: entries.length, unchanged: count('unchanged'), changed: count('changed'),
    new: count('new'), removed: count('removed'), entries,
  };
  await writeFile(join(options.outDir, 'report.json'), JSON.stringify(summary, null, 2));
  await writeFile(join(options.outDir, 'index.html'), renderReport(summary));
  log(`${summary.changed} changed, ${summary.new} new, ${summary.removed} removed, ${summary.unchanged} unchanged`);
  return summary;
}
