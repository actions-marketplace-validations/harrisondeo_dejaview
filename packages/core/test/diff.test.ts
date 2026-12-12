import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { compareImages, findRegions } from '../src/diff.ts';

type RGBA = [number, number, number, number];

function image(width: number, height: number, paint: (x: number, y: number) => RGBA): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = paint(x, y);
      const i = (y * width + x) * 4;
      png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

const WHITE: RGBA = [255, 255, 255, 255];
const BLUE: RGBA = [37, 99, 235, 255];
const GREEN: RGBA = [22, 163, 74, 255];
const box = (x0: number, y0: number, w: number, h: number, inside: RGBA) =>
  (x: number, y: number): RGBA => (x >= x0 && x < x0 + w && y >= y0 && y < y0 + h ? inside : WHITE);

describe('compareImages', () => {
  it('reports identical images as unchanged', () => {
    const a = image(100, 60, box(10, 10, 30, 20, BLUE));
    const result = compareImages(a, a);
    expect(result.changed).toBe(false);
    expect(result.changedPixels).toBe(0);
    expect(result.regions).toEqual([]);
  });

  it('detects a colour change and boxes it', () => {
    const a = image(200, 100, box(120, 40, 40, 20, BLUE));
    const b = image(200, 100, box(120, 40, 40, 20, GREEN));
    const result = compareImages(a, b);
    expect(result.changed).toBe(true);
    expect(result.changedPixels).toBe(800);
    expect(result.regions).toHaveLength(1);
    const [r] = result.regions;
    expect(r.x).toBeLessThanOrEqual(120);
    expect(r.y).toBeLessThanOrEqual(40);
    expect(r.x + r.width).toBeGreaterThanOrEqual(160);
    expect(r.y + r.height).toBeGreaterThanOrEqual(60);
  });

  it('detects a 1px shift', () => {
    const a = image(100, 60, box(10, 10, 30, 20, BLUE));
    const b = image(100, 60, box(11, 10, 30, 20, BLUE));
    const result = compareImages(a, b);
    expect(result.changed).toBe(true);
    expect(result.regions.length).toBeGreaterThan(0);
  });

  it('finds two separate regions for two separate changes', () => {
    const a = image(300, 100, () => WHITE);
    const b = image(300, 100, (x, y) => (x < 10 && y < 10) || (x >= 280 && y >= 90) ? BLUE : WHITE);
    const result = compareImages(a, b);
    expect(result.regions).toHaveLength(2);
  });

  it('treats a size change as changed and pads to the larger size', () => {
    const a = image(100, 50, () => WHITE);
    const b = image(100, 80, () => WHITE);
    const result = compareImages(a, b);
    expect(result.sizeChanged).toBe(true);
    expect(result.height).toBe(80);
    expect(result.changed).toBe(true);
    expect(result.regions[0].y).toBeLessThanOrEqual(50);
  });

  it('ignores changes below minChangedPercent', () => {
    const a = image(100, 100, () => WHITE);
    const b = image(100, 100, (x, y) => (x === 50 && y === 50 ? BLUE : WHITE));
    expect(compareImages(a, b).changed).toBe(true);
    expect(compareImages(a, b, { minChangedPercent: 0.5 }).changed).toBe(false);
  });

  it('writes a mask that is transparent except for changed pixels', () => {
    const a = image(40, 40, () => WHITE);
    const b = image(40, 40, box(0, 0, 4, 4, BLUE));
    const mask = PNG.sync.read(compareImages(a, b).maskPng);
    const alphaAt = (x: number, y: number) => mask.data[(y * 40 + x) * 4 + 3];
    expect(alphaAt(1, 1)).toBeGreaterThan(0);
    expect(alphaAt(30, 30)).toBe(0);
  });
});

describe('findRegions', () => {
  it('joins touching grid cells into one region', () => {
    const w = 64, h = 16;
    const data = new Uint8Array(w * h * 4);
    for (const x of [5, 20, 40]) data[(5 * w + x) * 4 + 3] = 255; // cells 0, 1 and 2 on one row
    expect(findRegions(data, w, h, 16, 0)).toEqual([{ x: 0, y: 0, width: 48, height: 16 }]);
  });
});

describe('renderHeatmap', () => {
  it('is hot over dense changes and clear far away from any change', async () => {
    const { renderHeatmap } = await import('../src/diff.ts');
    const w = 200, h = 100;
    const mask = new Uint8Array(w * h * 4);
    for (let y = 40; y < 60; y++) for (let x = 20; x < 40; x++) mask[(y * w + x) * 4 + 3] = 255; // a dense block
    mask[(50 * w + 120) * 4 + 3] = 255; // one stray pixel
    const heat = PNG.sync.read(renderHeatmap(mask, w, h));
    const at = (x: number, y: number) => Array.from(heat.data.slice((y * w + x) * 4, (y * w + x) * 4 + 4));
    const [r, g, , a] = at(30, 50);
    expect(a).toBeGreaterThan(150);
    expect(r).toBeGreaterThan(200);           // hot: red
    expect(g).toBeLessThan(120);
    expect(at(190, 5)[3]).toBe(0);            // clear far from any change
    const stray = at(120, 50);
    expect(stray[3]).toBeGreaterThan(0);      // a single changed pixel still shows
    expect(stray[2]).toBeGreaterThan(stray[0]); // but cool: more blue than red
  });

  it('is part of the compare result only when something changed', () => {
    const a = image(40, 40, () => WHITE);
    const b = image(40, 40, box(5, 5, 10, 10, BLUE));
    expect(compareImages(a, b).heatmapPng.length).toBeGreaterThan(0);
    expect(compareImages(a, a).heatmapPng.length).toBe(0);
  });
});
