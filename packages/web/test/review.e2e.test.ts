import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { chromium, type Browser, type Page } from 'playwright-core';
import { build as viteBuild } from 'vite';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../../server/src/app.ts';
import { createProject } from '../../server/src/auth.ts';
import { processBuildDiffs, type Services } from '../../server/src/builds.ts';
import { connect, runMigrations, type Database } from '../../server/src/db/client.ts';
import { InlineQueue } from '../../server/src/queue.ts';
import { DevAuth, TokenCipher } from '../../server/src/session.ts';
import { FsStorage } from '../../server/src/storage.ts';
import { BLUE, DB_URL, GREEN, GREY, PURPLE, dbReachable, makeCapture, resetDatabase, type Colour } from '../../server/test/helpers.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const enabled = await dbReachable();

describe.skipIf(!enabled)('review app in a browser', () => {
  let work: string;
  let database: Database;
  let server: ServerType;
  let base: string;
  let browser: Browser;
  let page: Page;
  let prBuildId: string;
  const errors: string[] = [];

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-web-'));
    const webDir = join(work, 'web');
    await viteBuild({ root: webRoot, logLevel: 'error', build: { outDir: webDir, emptyOutDir: true } });

    await resetDatabase();
    await runMigrations(DB_URL);
    database = connect(DB_URL);
    let handler: (req: Request) => Response | Promise<Response> = () => new Response('starting', { status: 503 });
    server = serve({ fetch: (req) => handler(req), port: 0 });
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const svc: Services = { db: database.db, storage: new FsStorage(join(work, 'storage'), base, 's'), queue: { enqueueDiff: async () => undefined } };
    const queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    handler = createApp(svc, { review: { auth: new DevAuth('dana'), cipher: new TokenCipher('x'), publicUrl: base }, webDir }).fetch;

    const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    let n = 0;
    const send = async (stories: Record<string, Colour>, commit: string, extra: { branch?: string; pr?: number; ancestors?: string[] } = {}) => {
      const dir = await makeCapture(join(work, `cap-${++n}`), stories);
      const r = await upload({ dir, apiUrl: base, token, commitSha: commit, branch: extra.branch ?? 'main', prNumber: extra.pr, ancestors: extra.ancestors ?? [], buildKey: `k${n}` });
      await queue.idle();
      return r;
    };
    await send({ 'button--primary': BLUE, 'button--secondary': GREY, 'card--default': GREY }, 'aaa0001');
    prBuildId = (await send({ 'button--primary': GREEN, 'button--secondary': GREY, 'card--default': PURPLE, 'badge--new': PURPLE }, 'bbb0001', { branch: 'feature/x', pr: 9, ancestors: ['aaa0001'] })).id;

    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on('pageerror', (e) => errors.push(e.message));
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('shows the landing page before sign-in, not an error', async () => {
    await page.goto(`${base}/`);
    await page.waitForSelector('.sw-landing');
    expect(await page.locator('.sw-error').count()).toBe(0);
    expect(await page.locator('.sw-landing h1').innerText()).toContain('Visual review');
  });

  it('signs in and lists the project with its latest build', async () => {
    await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
    await page.waitForSelector('.sw-card');
    expect(await page.locator('.sw-card').innerText()).toContain('web');
    expect(await page.locator('.sw-card .sw-badge').innerText()).toContain('To review');
  });

  it('shows builds for the project', async () => {
    await page.click('.sw-card');
    await page.waitForSelector('.sw-table tbody tr');
    expect(await page.locator('.sw-table tbody tr').count()).toBe(2);
    expect(await page.locator('.sw-table tbody tr').first().innerText()).toContain('feature/x');
  });

  it('reviews with the keyboard and the approve-all dialog', async () => {
    await page.goto(`${base}/builds/${prBuildId}`);
    await page.waitForSelector('.sw-item');
    const toReview = () => page.locator('.sw-filters button', { hasText: 'To review' }).innerText();
    expect(await toReview()).toContain('3');

    await page.keyboard.press('a');
    await expect.poll(toReview).toContain('2');
    await page.keyboard.press('r');
    await expect.poll(() => page.locator('.sw-buildbar .sw-badge').first().innerText()).toContain('Rejected');

    // Undo the rejection from the Rejected list.
    await page.locator('.sw-filters button', { hasText: 'Rejected' }).click();
    await page.keyboard.press('u');
    await expect.poll(() => page.locator('.sw-buildbar .sw-badge').first().innerText()).toContain('To review');

    await page.locator('.sw-filters button', { hasText: 'To review' }).click();
    await page.getByRole('button', { name: /Approve all/ }).click();
    await page.locator('dialog[open] .sw-button.approve').click();
    await expect.poll(() => page.locator('.sw-buildbar .sw-badge').first().innerText()).toContain('Approved');
    expect(await page.locator('.sw-empty h2').innerText()).toBe('All changes reviewed');
  });

  it('switches between the three views for a changed story', async () => {
    await page.locator('.sw-filters button', { hasText: 'All' }).click();
    await page.locator('.sw-item', { hasText: 'Primary' }).click();
    await page.waitForSelector('.sw-pair');
    await page.keyboard.press('2');
    await page.waitForSelector('.sw-handle');
    await page.keyboard.press('h');
    await page.waitForSelector('img.sw-heat');
    expect(await page.locator('img.sw-heat').getAttribute('src')).toContain('/heatmaps/');
    expect(await page.locator('.sw-toggle').getAttribute('aria-pressed')).toBe('true');
    await page.keyboard.press('h');
    expect(await page.locator('img.sw-heat').count()).toBe(0);
    await page.keyboard.press('3');
    await page.waitForSelector('.sw-region');
    const images = await page.locator('.sw-frame img').evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).naturalWidth));
    expect(images.every((w) => w > 0)).toBe(true);
  });

  it('had no page errors', () => {
    expect(errors).toEqual([]);
  });
});
