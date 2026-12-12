import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capture } from '../src/capture.ts';
import { compareLocal } from '../src/compare-local.ts';

/**
 * A minimal fake Storybook build: index.json plus an iframe.html that renders
 * the story named in ?id= into #storybook-root, like the real one does.
 */
async function writeFakeStorybook(dir: string, variant: 'a' | 'b') {
  await mkdir(dir, { recursive: true });
  const entries: Record<string, unknown> = {};
  const add = (id: string, title: string, name: string, tags: string[] = []) => {
    entries[id] = { id, title, name, type: 'story', tags, importPath: `./${title}.stories.ts` };
  };
  add('button--primary', 'Button', 'Primary');
  add('button--secondary', 'Button', 'Secondary');
  add('card--default', 'Card', 'Default');
  add('card--animated', 'Card', 'Animated');
  add('legacy--skipped', 'Legacy', 'Skipped', ['no-snapshot']);
  add('broken--throws', 'Broken', 'Throws');
  add('page--long', 'Page', 'Long');
  add('layout--below-fold', 'Layout', 'Below fold');
  if (variant === 'b') add('badge--default', 'Badge', 'Default');
  else add('tooltip--default', 'Tooltip', 'Default');
  entries['button--docs'] = { id: 'button--docs', title: 'Button', name: 'Docs', type: 'docs' };
  await writeFile(join(dir, 'index.json'), JSON.stringify({ v: 5, entries }));

  const primaryColour = variant === 'a' ? '#2563eb' : '#16a34a';
  const cardPadding = variant === 'a' ? 16 : 20;
  await writeFile(join(dir, 'iframe.html'), `<!DOCTYPE html>
<html><head><style>
body { margin: 0; font: 14px sans-serif; }
#storybook-root { padding: 16px; display: inline-block; }
.btn { border: 0; border-radius: 6px; padding: 8px 14px; color: #fff; }
.panel { border: 1px solid #ddd; border-radius: 8px; padding: 16px; width: 220px; }
.card { border: 1px solid #ddd; border-radius: 8px; padding: ${cardPadding}px; width: 220px; }
@keyframes spin { to { transform: rotate(360deg); } }
.spinner { width: 24px; height: 24px; border: 3px solid #ddd; border-top-color: #2563eb; border-radius: 50%; animation: spin 1s linear infinite; }
</style></head>
<body><div id="storybook-root"></div>
<script>
const id = new URLSearchParams(location.search).get('id');
const root = document.getElementById('storybook-root');
const stories = {
  'button--primary': '<button class="btn" style="background:${primaryColour}">Save</button>',
  'button--secondary': '<button class="btn" style="background:#6b7280">Cancel</button>',
  'card--default': '<div class="card"><strong>Card title</strong><p>Some body text.</p><small>' + new Date().toISOString().slice(0, 10) + '</small></div>',
  'card--animated': '<div class="panel"><div class="spinner"></div></div>',
  'badge--default': '<span class="btn" style="background:#9333ea">New</span>',
  'tooltip--default': '<span class="btn" style="background:#111">Tip</span>',
  'page--long': '<div style="height:1500px;background:linear-gradient(#eef,#fee)">Long page</div>',
  'layout--below-fold': '<div style="margin-top:900px;width:120px;height:40px;background:#2563eb"></div>',
};
if (id === 'page--long') document.body.classList.add('sb-main-fullscreen');
setTimeout(() => {
  if (id === 'broken--throws') { document.body.classList.add('sb-show-errordisplay'); return; }
  root.innerHTML = stories[id] || '';
}, 50);
</script></body></html>`);
}

describe('capture and compare-local (real Chromium)', () => {
  let work: string;

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-e2e-'));
    await writeFakeStorybook(join(work, 'sb-a'), 'a');
    await writeFakeStorybook(join(work, 'sb-b'), 'b');
  });

  afterAll(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it('captures stories, skips tagged and docs entries, and records render failures', async () => {
    const { manifest, failures } = await capture({
      storybook: join(work, 'sb-a'),
      outDir: join(work, 'cap-a'),
      viewports: [{ name: '800x600', width: 800, height: 600 }],
      concurrency: 3,
      verify: true,
      timeoutMs: 10_000,
    });
    expect(manifest.snapshots.map((s) => s.storyId)).toEqual([
      'button--primary', 'button--secondary', 'card--animated', 'card--default', 'layout--below-fold', 'page--long', 'tooltip--default',
    ]);
    expect(manifest.snapshots.every((s) => !s.flaky)).toBe(true);
    expect(failures.map((f) => f.storyId)).toEqual(['broken--throws']);
  }, 60_000);

  it('crops components to their content and captures pages at full length', async () => {
    const manifest = JSON.parse(await readFile(join(work, 'cap-a', 'manifest.json'), 'utf8')) as { snapshots: { storyId: string; width: number; height: number }[] };
    const size = (id: string) => manifest.snapshots.find((s) => s.storyId === id)!;
    // A button is far narrower than the 800px viewport: cropped, with 8px padding each side.
    expect(size('button--primary').width).toBeLessThan(120);
    expect(size('button--primary').height).toBeLessThan(60);
    // A fullscreen page is captured at full length, beyond the 600px viewport
    // (1500px of content plus the root's 16px padding top and bottom).
    expect(size('page--long')).toMatchObject({ width: 800, height: 1532 });
    // Content below the fold is still found and cropped: 120x40 plus padding.
    expect(size('layout--below-fold')).toMatchObject({ width: 136, height: 56 });
  });

  it('gives the same hashes on a second run of the same build', async () => {
    const first = JSON.parse(await readFile(join(work, 'cap-a', 'manifest.json'), 'utf8'));
    const { manifest } = await capture({
      storybook: join(work, 'sb-a'),
      outDir: join(work, 'cap-a2'),
      viewports: [{ name: '800x600', width: 800, height: 600 }],
      timeoutMs: 10_000,
    });
    expect(manifest.snapshots.map((s) => s.hash)).toEqual(first.snapshots.map((s: { hash: string }) => s.hash));
  }, 60_000);

  it('reports changed, new, removed and unchanged stories with a review page', async () => {
    await capture({
      storybook: join(work, 'sb-b'),
      outDir: join(work, 'cap-b'),
      viewports: [{ name: '800x600', width: 800, height: 600 }],
      timeoutMs: 10_000,
    });
    const summary = await compareLocal({ baseDir: join(work, 'cap-a'), headDir: join(work, 'cap-b'), outDir: join(work, 'report') });
    const kinds = Object.fromEntries(summary.entries.map((e) => [e.storyId, e.kind]));
    expect(kinds).toEqual({
      'badge--default': 'new',
      'button--primary': 'changed',
      'button--secondary': 'unchanged',
      'card--animated': 'unchanged',
      'card--default': 'changed',
      'layout--below-fold': 'unchanged',
      'page--long': 'unchanged',
      'tooltip--default': 'removed',
    });
    const primary = summary.entries.find((e) => e.storyId === 'button--primary')!;
    expect(primary.regions.length).toBeGreaterThan(0);
    expect(existsSync(join(work, 'report', primary.mask!))).toBe(true);
    expect(existsSync(join(work, 'report', 'index.html'))).toBe(true);
  }, 60_000);
});

describe('normalisePng', () => {
  it('gives the same hash for the same pixels, whatever the PNG encoding', async () => {
    const { PNG } = await import('pngjs');
    const { normalisePng } = await import('../src/capture.ts');
    const img = new PNG({ width: 4, height: 4 });
    img.data.fill(200);
    const fast = PNG.sync.write(img, { deflateLevel: 1 });
    const small = PNG.sync.write(img, { deflateLevel: 9, filterType: 4 });
    expect(fast.equals(small)).toBe(false);
    expect(normalisePng(fast).hash).toBe(normalisePng(small).hash);
    expect(normalisePng(fast)).toMatchObject({ width: 4, height: 4 });
  });
});
