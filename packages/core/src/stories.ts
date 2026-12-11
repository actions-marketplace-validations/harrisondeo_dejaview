import { fnv1a } from './hash.ts';
import type { StoryEntry } from './types.ts';

interface RawEntry {
  id: string;
  title?: string;
  kind?: string;
  name?: string;
  story?: string;
  type?: string;
  tags?: string[];
}

/**
 * Read the story list from a running Storybook.
 * Storybook 7+ serves /index.json; Storybook 6 serves /stories.json.
 */
export async function fetchStoryIndex(baseUrl: string, fetchFn: typeof fetch = fetch): Promise<StoryEntry[]> {
  const root = baseUrl.replace(/\/+$/, '');
  for (const file of ['index.json', 'stories.json']) {
    const res = await fetchFn(`${root}/${file}`);
    if (!res.ok) continue;
    const body = (await res.json()) as { entries?: Record<string, RawEntry>; stories?: Record<string, RawEntry> };
    return parseStoryIndex(body);
  }
  throw new Error(`No index.json or stories.json found at ${root}. Is this a Storybook build?`);
}

export function parseStoryIndex(body: { entries?: Record<string, RawEntry>; stories?: Record<string, RawEntry> }): StoryEntry[] {
  const raw = Object.values(body.entries ?? body.stories ?? {});
  return raw
    .filter((e) => (e.type ?? 'story') === 'story')
    .map((e) => ({
      id: e.id,
      title: e.title ?? e.kind ?? '',
      name: e.name ?? e.story ?? e.id,
      tags: e.tags ?? [],
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Turn a simple glob ("button--*", "forms-*") into a RegExp. Only "*" and "?" are special. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export interface StoryFilter {
  include?: string[];
  exclude?: string[];
  skipTag?: string;
}

export function filterStories(stories: StoryEntry[], filter: StoryFilter = {}): StoryEntry[] {
  const skipTag = filter.skipTag ?? 'no-snapshot';
  const include = (filter.include ?? []).map(globToRegExp);
  const exclude = (filter.exclude ?? []).map(globToRegExp);
  return stories.filter((s) => {
    if (s.tags.includes(skipTag)) return false;
    if (include.length && !include.some((r) => r.test(s.id))) return false;
    if (exclude.some((r) => r.test(s.id))) return false;
    return true;
  });
}

/** Keep the stories for shard `index` (1-based) of `total`. Each story lands in exactly one shard. */
export function shardStories(stories: StoryEntry[], index: number, total: number): StoryEntry[] {
  if (!Number.isInteger(total) || total < 1) throw new Error(`Invalid shard total: ${total}`);
  if (!Number.isInteger(index) || index < 1 || index > total) throw new Error(`Invalid shard index: ${index}/${total}`);
  return stories.filter((s) => fnv1a(s.id) % total === index - 1);
}

export function parseShard(value: string): { index: number; total: number } {
  const m = /^(\d+)\/(\d+)$/.exec(value);
  if (!m) throw new Error(`Shard must look like "1/4", got "${value}"`);
  return { index: Number(m[1]), total: Number(m[2]) };
}
