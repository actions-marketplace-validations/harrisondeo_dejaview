import { describe, expect, it } from 'vitest';
import { filterStories, globToRegExp, parseShard, parseStoryIndex, shardStories } from '../src/stories.ts';

const index = {
  v: 5,
  entries: {
    'button--primary': { id: 'button--primary', title: 'Button', name: 'Primary', type: 'story', tags: ['dev'] },
    'button--docs': { id: 'button--docs', title: 'Button', name: 'Docs', type: 'docs', tags: [] },
    'card--default': { id: 'card--default', title: 'Card', name: 'Default', type: 'story', tags: ['no-snapshot'] },
    'forms-input--empty': { id: 'forms-input--empty', title: 'Forms/Input', name: 'Empty', type: 'story' },
  },
};

describe('parseStoryIndex', () => {
  it('keeps stories, drops docs, sorts by id', () => {
    expect(parseStoryIndex(index).map((s) => s.id)).toEqual(['button--primary', 'card--default', 'forms-input--empty']);
  });

  it('reads the Storybook 6 stories.json shape', () => {
    const v6 = { stories: { 'a--b': { id: 'a--b', kind: 'A', story: 'B' } } };
    expect(parseStoryIndex(v6)).toEqual([{ id: 'a--b', title: 'A', name: 'B', tags: [] }]);
  });
});

describe('filterStories', () => {
  const stories = parseStoryIndex(index);
  it('skips no-snapshot stories by default', () => {
    expect(filterStories(stories).map((s) => s.id)).toEqual(['button--primary', 'forms-input--empty']);
  });
  it('applies include and exclude globs', () => {
    expect(filterStories(stories, { include: ['forms-*'] }).map((s) => s.id)).toEqual(['forms-input--empty']);
    expect(filterStories(stories, { exclude: ['button--*'] }).map((s) => s.id)).toEqual(['forms-input--empty']);
  });
  it('escapes regex characters in globs', () => {
    expect(globToRegExp('a.b*').test('axb')).toBe(false);
  });
});

describe('shardStories', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `story-${i}--default`, title: 'S', name: 'D', tags: [] }));
  it('puts every story in exactly one shard', () => {
    const shards = [1, 2, 3, 4].map((i) => shardStories(many, i, 4).map((s) => s.id));
    const all = shards.flat();
    expect(all).toHaveLength(200);
    expect(new Set(all).size).toBe(200);
    for (const s of shards) expect(s.length).toBeGreaterThan(20);
  });
  it('rejects bad shard values', () => {
    expect(() => shardStories(many, 5, 4)).toThrow();
    expect(() => parseShard('2-4')).toThrow();
    expect(parseShard('2/4')).toEqual({ index: 2, total: 4 });
  });
});
