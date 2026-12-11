import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import type { Region } from './types.ts';

export interface CompareOptions {
  /** Colour distance threshold, 0..1. Higher ignores smaller colour changes. */
  threshold?: number;
  /** Changes below this percent of pixels count as unchanged. */
  minChangedPercent?: number;
  /** Grid cell size in px for grouping changed pixels into regions. */
  regionCell?: number;
  /** Padding in px added around each region. */
  regionPadding?: number;
}

export interface CompareResult {
  changed: boolean;
  width: number;
  height: number;
  changedPixels: number;
  changedPercent: number;
  sizeChanged: boolean;
  /** Faded base image with changed pixels in red. */
  diffPng: Buffer;
  /** Changed pixels in red on a transparent background, for overlays. */
  maskPng: Buffer;
  regions: Region[];
}

/** Copy an image onto a larger transparent canvas, top-left aligned. */
function padTo(img: PNG, width: number, height: number): PNG {
  if (img.width === width && img.height === height) return img;
  const out = new PNG({ width, height });
  out.data.fill(0);
  PNG.bitblt(img, out, 0, 0, img.width, img.height, 0, 0);
  return out;
}

export function compareImages(basePng: Buffer, headPng: Buffer, options: CompareOptions = {}): CompareResult {
  const threshold = options.threshold ?? 0.1;
  const minChangedPercent = options.minChangedPercent ?? 0;
  const base = PNG.sync.read(basePng);
  const head = PNG.sync.read(headPng);
  const width = Math.max(base.width, head.width);
  const height = Math.max(base.height, head.height);
  const sizeChanged = base.width !== head.width || base.height !== head.height;
  const a = padTo(base, width, height);
  const b = padTo(head, width, height);

  const mask = new PNG({ width, height });
  const changedPixels = pixelmatch(a.data, b.data, mask.data, width, height, {
    threshold,
    includeAA: false,
    diffMask: true,
    diffColor: [255, 0, 0],
  });
  const diff = new PNG({ width, height });
  pixelmatch(a.data, b.data, diff.data, width, height, {
    threshold,
    includeAA: false,
    alpha: 0.15,
    diffColor: [255, 0, 0],
    aaColor: [255, 210, 0],
  });

  const changedPercent = width * height === 0 ? 0 : (changedPixels / (width * height)) * 100;
  const changed = changedPixels > 0 && changedPercent >= minChangedPercent;
  return {
    changed,
    width,
    height,
    changedPixels,
    changedPercent,
    sizeChanged,
    diffPng: PNG.sync.write(diff),
    maskPng: PNG.sync.write(mask),
    regions: changed
      ? findRegions(mask.data, width, height, options.regionCell ?? 16, options.regionPadding ?? 8)
      : [],
  };
}

/**
 * Group changed pixels into boxes: mark each grid cell with any changed pixel,
 * join touching cells (8 directions), then return padded bounding boxes.
 */
export function findRegions(maskData: Uint8Array, width: number, height: number, cell = 16, padding = 8): Region[] {
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const hot = new Uint8Array(cols * rows);
  for (let y = 0; y < height; y++) {
    const rowBase = Math.floor(y / cell) * cols;
    for (let x = 0; x < width; x++) {
      if (maskData[(y * width + x) * 4 + 3] > 0) hot[rowBase + Math.floor(x / cell)] = 1;
    }
  }

  const seen = new Uint8Array(cols * rows);
  const regions: Region[] = [];
  for (let start = 0; start < hot.length; start++) {
    if (!hot[start] || seen[start]) continue;
    let minC = cols, minR = rows, maxC = -1, maxR = -1;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      const c = i % cols, r = (i - c) / cols;
      minC = Math.min(minC, c); maxC = Math.max(maxC, c);
      minR = Math.min(minR, r); maxR = Math.max(maxR, r);
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const nr = r + dr, nc = c + dc;
          if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) continue;
          const j = nr * cols + nc;
          if (hot[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
    }
    const x0 = Math.max(0, minC * cell - padding);
    const y0 = Math.max(0, minR * cell - padding);
    const x1 = Math.min(width, (maxC + 1) * cell + padding);
    const y1 = Math.min(height, (maxR + 1) * cell + padding);
    regions.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
  }
  return regions.sort((p, q) => p.y - q.y || p.x - q.x);
}
