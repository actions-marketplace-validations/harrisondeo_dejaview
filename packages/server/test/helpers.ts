import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import postgres from 'postgres';
import { sha256, type CaptureManifest } from '@snapwise/core';

export const DB_URL = process.env.TEST_DATABASE_URL ?? 'postgres://snapwise:snapwise@127.0.0.1:5432/snapwise_test';

export async function dbReachable(): Promise<boolean> {
  const client = postgres(DB_URL, { max: 1, connect_timeout: 2, onnotice: () => undefined });
  try { await client`select 1`; return true; } catch { return false; } finally { await client.end(); }
}

export type Colour = [number, number, number];
export const BLUE: Colour = [37, 99, 235];
export const GREEN: Colour = [22, 163, 74];
export const GREY: Colour = [107, 114, 128];
export const PURPLE: Colour = [147, 51, 234];

export function png(colour: Colour, w = 120, h = 40): Buffer {
  const img = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    const x = i % w;
    const inBox = x >= 10 && x < 90;
    img.data.set(inBox ? [...colour, 255] : [255, 255, 255, 255], i * 4);
  }
  return PNG.sync.write(img);
}

/** Write a capture folder like `snapwise capture` does, without a browser. */
export async function makeCapture(dir: string, stories: Record<string, Colour>): Promise<string> {
  await mkdir(join(dir, 'images'), { recursive: true });
  const manifest: CaptureManifest = { version: 1, storybookUrl: 'test', capturedAt: new Date().toISOString(), snapshots: [] };
  for (const [storyId, colour] of Object.entries(stories)) {
    const data = png(colour);
    const file = `images/${storyId}__100x100.png`;
    await writeFile(join(dir, file), data);
    manifest.snapshots.push({ storyId, title: storyId.split('--')[0], name: storyId.split('--')[1], viewport: '100x100', hash: sha256(data), file, width: 120, height: 40, flaky: false });
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}


/** Drop everything and run migrations: a clean database for one test file. */
export async function resetDatabase(url = DB_URL): Promise<void> {
  const reset = postgres(url, { max: 1, onnotice: () => undefined });
  await reset`drop schema if exists public cascade`;
  await reset`drop schema if exists drizzle cascade`;
  await reset`drop schema if exists pgboss cascade`;
  await reset`create schema public`;
  await reset.end();
}
