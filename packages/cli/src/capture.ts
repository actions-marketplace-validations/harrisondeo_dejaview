import { mkdir, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { PNG } from 'pngjs';
import {
  compareImages, fetchStoryIndex, filterStories, shardStories, sha256,
  type A11yResult, type CaptureManifest, type SnapshotRecord, type StoryError, type StoryEntry, type Viewport,
} from '@dejaview/core';
import { checkAccessibility, checkFailed } from './a11y.ts';
import { watchErrors } from './errors.ts';
import { serveStatic } from './serve.ts';

export interface CaptureOptions {
  /** A Storybook build folder or a URL. */
  storybook: string;
  outDir: string;
  viewports: Viewport[];
  concurrency?: number;
  shard?: { index: number; total: number };
  include?: string[];
  exclude?: string[];
  verify?: boolean;
  timeoutMs?: number;
  /** Space in px kept around cropped component stories. Default 8. */
  cropPadding?: number;
  /** Check each story with axe-core. Default true. */
  a11y?: boolean;
  /** Report errors while each story loads (uncaught errors, console errors, failed requests). Default true. */
  errors?: boolean;
  /** Fixed time for Date.now() and new Date() in stories. */
  fixedTime?: string;
  log?: (msg: string) => void;
}

export interface CaptureFailure {
  storyId: string;
  viewport: string;
  error: string;
}

export interface CaptureResult {
  manifest: CaptureManifest;
  failures: CaptureFailure[];
}

/** CSS that stops animations, transitions and the blinking caret. */
const STABILISE_CSS = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  caret-color: transparent !important;
  scroll-behavior: auto !important;
}
/* Scrollbars can come and go while a page settles, which shifts the layout. */
html, body { scrollbar-width: none !important; }
::-webkit-scrollbar { display: none !important; }`;

/** Colour threshold for --verify. Matches the server's default. */
const VERIFY_THRESHOLD = 0.1;

/**
 * Re-encode a screenshot from its pixels. The browser does not always write
 * the same PNG bytes for the same pixels; this way, identical pixels always
 * give the same file and hash, so unchanged stories are never uploaded again.
 */
export function normalisePng(input: Buffer): { png: Buffer; hash: string; width: number; height: number } {
  const decoded = PNG.sync.read(input);
  const png = PNG.sync.write(decoded, { colorType: 6, inputColorType: 6, deflateLevel: 6 });
  return { png, hash: sha256(png), width: decoded.width, height: decoded.height };
}

export function parseViewports(value: string): Viewport[] {
  return value.split(',').map((part) => {
    const m = /^\s*(\d+)x(\d+)\s*$/.exec(part);
    if (!m) throw new Error(`Viewport must look like "1280x800", got "${part}"`);
    return { name: `${m[1]}x${m[2]}`, width: Number(m[1]), height: Number(m[2]) };
  });
}

export function snapshotKey(storyId: string, viewport: string): string {
  return `${storyId}__${viewport}`;
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

/** A screenshot, and where it starts on the page. */
interface Shot { png: Buffer; origin: { x: number; y: number } }

async function captureStory(page: Page, baseUrl: string, story: StoryEntry, timeoutMs: number, padding: number): Promise<Shot> {
  const url = `${baseUrl}/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`;
  await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
  const state = await page.waitForFunction(
    () => {
      if (document.body.classList.contains('sb-show-errordisplay')) return 'error';
      const root = document.querySelector('#storybook-root') ?? document.querySelector('#root');
      return root && root.childElementCount > 0 ? 'ready' : false;
    },
    undefined,
    { timeout: timeoutMs },
  );
  if ((await state.jsonValue()) === 'error') {
    const text = await page.locator('#error-message, .sb-errordisplay').first().innerText({ timeout: 1000 }).catch(() => '');
    throw new Error(`Story failed to render${text ? `: ${text.trim().slice(0, 300)}` : ''}`);
  }
  await page.addStyleTag({ content: STABILISE_CSS });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 5000) }).catch(() => undefined);

  // Let layout settle after the styles above: two animation frames.
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

  const mode = await captureModeFor(page, story);
  const shot = { animations: 'disabled' as const, caret: 'hide' as const };
  let origin = { x: 0, y: 0 };
  const take = async (): Promise<Buffer> => {
    origin = { x: 0, y: 0 };
    if (mode === 'page') return page.screenshot({ ...shot, fullPage: true });
    if (mode === 'viewport') return page.screenshot(shot);
    const clip = await contentBox(page, padding);
    // Nothing visible to measure (empty story or only a portal): take the page.
    if (!clip) return page.screenshot({ ...shot, fullPage: true });
    origin = { x: clip.x, y: clip.y };
    return page.screenshot({ ...shot, fullPage: true, clip });
  };
  const png = await stableScreenshot(take, page);
  return { png, origin };
}

/** How many screenshots to try before giving up on two identical ones in a row. */
const MAX_STABLE_ATTEMPTS = 5;

/**
 * Take screenshots until two in a row have the same pixels, like Playwright's
 * toHaveScreenshot. Catches content that is still settling (fonts, layout,
 * late rendering) when the first screenshot is taken. If the page never
 * settles, the last screenshot is used.
 */
export async function stableScreenshot(take: () => Promise<Buffer>, page?: Page): Promise<Buffer> {
  let previous = await take();
  for (let attempt = 1; attempt < MAX_STABLE_ATTEMPTS; attempt++) {
    if (page) await page.waitForTimeout(attempt === 1 ? 50 : 150);
    const next = await take();
    if (samePixels(previous, next)) return next;
    previous = next;
  }
  return previous;
}

function samePixels(a: Buffer, b: Buffer): boolean {
  if (a.equals(b)) return true;
  const pa = PNG.sync.read(a);
  const pb = PNG.sync.read(b);
  return pa.width === pb.width && pa.height === pb.height && pa.data.equals(pb.data);
}

export type CaptureMode = 'content' | 'page' | 'viewport';

/** A Dejaview tag on the story, such as dejaview-page. The old snapwise- names still work. */
const hasTag = (story: { tags: string[] }, name: string) =>
  story.tags.includes(`dejaview-${name}`) || story.tags.includes(`snapwise-${name}`);

/**
 * How to frame a story. A tag on the story wins (dejaview-page,
 * dejaview-viewport, dejaview-content); otherwise stories with Storybook's
 * fullscreen layout are pages, and everything else is cropped to its content.
 */
async function captureModeFor(page: Page, story: StoryEntry): Promise<CaptureMode> {
  for (const mode of ['page', 'viewport', 'content'] as const) {
    if (hasTag(story, mode)) return mode;
  }
  const fullscreen = await page.evaluate(() => document.body.classList.contains('sb-main-fullscreen'));
  return fullscreen ? 'page' : 'content';
}

/**
 * The smallest box around everything the story renders, in page coordinates,
 * plus padding so borders and shadows are not cut off. Looks at every visible
 * element under the root, so absolutely positioned parts are included.
 */
async function contentBox(page: Page, padding: number): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return page.evaluate((pad) => {
    const root = document.querySelector('#storybook-root') ?? document.querySelector('#root');
    if (!root) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const all = root.querySelectorAll('*');
    const elements = all.length > 5000 ? Array.from(root.children) : Array.from(all);
    for (const el of elements) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'contents') continue;
      x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top);
      x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom);
    }
    if (!Number.isFinite(x0)) return null;
    const docW = document.documentElement.scrollWidth;
    const docH = document.documentElement.scrollHeight;
    const left = Math.max(0, Math.floor(x0 + window.scrollX - pad));
    const top = Math.max(0, Math.floor(y0 + window.scrollY - pad));
    const right = Math.min(Math.max(docW, Math.ceil(x1 + window.scrollX)), Math.ceil(x1 + window.scrollX + pad));
    const bottom = Math.min(Math.max(docH, Math.ceil(y1 + window.scrollY)), Math.ceil(y1 + window.scrollY + pad));
    return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
  }, padding);
}

export async function capture(options: CaptureOptions): Promise<CaptureResult> {
  const log = options.log ?? (() => undefined);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const concurrency = Math.max(1, options.concurrency ?? 8);
  const padding = Math.max(0, options.cropPadding ?? 8);
  const imagesDir = join(options.outDir, 'images');
  await mkdir(imagesDir, { recursive: true });

  const server = (await isDirectory(options.storybook)) ? await serveStatic(options.storybook) : null;
  const baseUrl = (server?.url ?? options.storybook).replace(/\/+$/, '');
  const browser = await chromium.launch().catch(async (err: Error) => {
    // Close the file server, or the process never exits.
    await server?.close();
    if (/Executable doesn't exist/.test(err.message)) {
      throw new Error('Chromium for Dejaview is not installed. Run: npm run setup:browser');
    }
    throw err;
  });
  const snapshots: SnapshotRecord[] = [];
  const failures: CaptureFailure[] = [];

  try {
    let stories = filterStories(await fetchStoryIndex(baseUrl), { include: options.include, exclude: options.exclude });
    if (options.shard) stories = shardStories(stories, options.shard.index, options.shard.total);
    log(`Capturing ${stories.length} stories x ${options.viewports.length} viewports from ${baseUrl}`);

    for (const viewport of options.viewports) {
      const context: BrowserContext = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: 1,
        reducedMotion: 'reduce',
        timezoneId: 'UTC',
        locale: 'en-GB',
        colorScheme: 'light',
      });
      await context.clock.setFixedTime(new Date(options.fixedTime ?? '2024-01-01T12:00:00Z'));

      const queue = [...stories];
      const worker = async () => {
        const page = await context.newPage();
        const watcher = watchErrors(page, baseUrl);
        for (let story = queue.shift(); story; story = queue.shift()) {
          try {
            const shoot = async () => {
              watcher.reset();
              const { png, origin } = await captureStory(page, baseUrl, story, timeoutMs, padding);
              return { ...normalisePng(png), origin };
            };
            let shot = await shoot();
            let flaky = false;
            if (options.verify) {
              const again = await shoot();
              // Flaky only if a person could see the difference: the same test the server uses.
              if (again.hash !== shot.hash && compareImages(shot.png, again.png, { threshold: VERIFY_THRESHOLD }).changedPixels > 0) {
                flaky = true;
                shot = await shoot();
              }
            }
            const { png, hash, width, height, origin } = shot;
            // Errors from the load that gave the screenshot.
            const errors: StoryError[] | undefined = options.errors !== false && !hasTag(story, 'no-errors') ? watcher.take() : undefined;
            const file = `images/${snapshotKey(story.id, viewport.name)}.png`;
            await writeFile(join(options.outDir, file), png);
            // After the screenshot, so the check cannot change what it shows.
            let a11y: A11yResult | undefined;
            if (options.a11y !== false) {
              a11y = await checkAccessibility(page, story.id, origin, { width, height }, timeoutMs).catch((err: unknown) => {
                const error = err instanceof Error ? err.message.split('\n')[0] : String(err);
                log(`  accessibility check failed: ${story.id} @ ${viewport.name}: ${error}`);
                return checkFailed(error);
              });
            }
            snapshots.push({ storyId: story.id, title: story.title, name: story.name, viewport: viewport.name, hash, file, width, height, flaky, ...(a11y ? { a11y } : {}), ...(errors ? { errors } : {}) });
          } catch (err) {
            const error = err instanceof Error ? err.message.split('\n')[0] : String(err);
            failures.push({ storyId: story.id, viewport: viewport.name, error });
            log(`  failed: ${story.id} @ ${viewport.name}: ${error}`);
          }
        }
        await page.close();
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, stories.length || 1) }, worker));
      await context.close();
    }
  } finally {
    await browser.close();
    await server?.close();
  }

  snapshots.sort((a, b) => a.storyId.localeCompare(b.storyId) || a.viewport.localeCompare(b.viewport));
  const manifest: CaptureManifest = {
    version: 1,
    storybookUrl: server ? options.storybook : baseUrl,
    capturedAt: new Date().toISOString(),
    snapshots,
  };
  await writeFile(join(options.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  log(`Captured ${snapshots.length} snapshots, ${failures.length} failed, ${snapshots.filter((s) => s.flaky).length} flaky`);
  if (options.a11y !== false) {
    const issues = snapshots.reduce((n, s) => n + (s.a11y?.violations.reduce((m, v) => m + v.nodes.length, 0) ?? 0), 0);
    const withIssues = snapshots.filter((s) => s.a11y?.violations.length).length;
    log(`Accessibility: ${issues} ${issues === 1 ? 'problem' : 'problems'} in ${withIssues} of ${snapshots.length} snapshots`);
  }
  if (options.errors !== false) {
    const errors = snapshots.reduce((n, s) => n + (s.errors?.length ?? 0), 0);
    const withErrors = snapshots.filter((s) => s.errors?.length).length;
    log(`Story errors: ${errors} ${errors === 1 ? 'error' : 'errors'} in ${withErrors} of ${snapshots.length} snapshots`);
  }
  return { manifest, failures };
}
