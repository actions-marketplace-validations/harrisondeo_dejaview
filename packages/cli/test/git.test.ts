import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitInfo } from '../src/git.ts';

function repo(initialBranch: string): { dir: string; run(...args: string[]): string } {
  const dir = mkdtempSync(join(tmpdir(), 'sw-git-'));
  const run = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run('init', '-q', '-b', initialBranch);
  return { dir, run };
}

describe('gitInfo', () => {
  it('has no ancestors on the first commit of main', () => {
    const r = repo('main');
    r.run('commit', '-q', '--allow-empty', '-m', 'first');
    expect(gitInfo({ baseBranch: 'main', cwd: r.dir })).toMatchObject({ branch: 'main', ancestors: [] });
    rmSync(r.dir, { recursive: true, force: true });
  });

  it("starts a branch's ancestors at its merge-base with main", () => {
    const r = repo('main');
    r.run('commit', '-q', '--allow-empty', '-m', 'm1');
    const m1 = r.run('rev-parse', 'HEAD');
    r.run('commit', '-q', '--allow-empty', '-m', 'm2');
    const m2 = r.run('rev-parse', 'HEAD');
    r.run('checkout', '-q', '-b', 'feature');
    r.run('commit', '-q', '--allow-empty', '-m', 'f1');
    const info = gitInfo({ baseBranch: 'main', cwd: r.dir });
    expect(info.ancestors).toEqual([m2, m1]);
    expect(info.warning).toBeUndefined();
    rmSync(r.dir, { recursive: true, force: true });
  });

  it('warns instead of failing when the base branch is missing (for example a shallow CI checkout)', () => {
    const r = repo('feature');
    r.run('commit', '-q', '--allow-empty', '-m', 'f1');
    const info = gitInfo({ baseBranch: 'main', cwd: r.dir });
    expect(info.ancestors).toEqual([]);
    expect(info.warning).toMatch(/fetch-depth/);
    rmSync(r.dir, { recursive: true, force: true });
  });
});

describe('upload network errors', () => {
  it('names the address that failed and explains upload links', async () => {
    const { mkdtempSync: mk, writeFileSync, mkdirSync } = await import('node:fs');
    const { upload } = await import('../src/upload.ts');
    const dir = mk(join(tmpdir(), 'sw-up-'));
    mkdirSync(join(dir, 'images'));
    writeFileSync(join(dir, 'images', 'a.png'), 'x');
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, storybookUrl: '', capturedAt: '', snapshots: [{ storyId: 'a--b', title: 'A', name: 'B', viewport: '1x1', hash: 'a'.repeat(64), file: 'images/a.png', width: 1, height: 1, flaky: false }] }));
    const fakeFetch = (async (url: string) => {
      if (url.includes('/missing')) return Response.json({ uploads: [{ hash: 'a'.repeat(64), url: 'http://localhost:8333/snapwise/x' }] });
      if (url.includes('/builds')) return Response.json({ build: { id: 'b1', number: 1, status: 'uploading' } });
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    await expect(upload({ dir, apiUrl: 'https://snapwise.example.com', token: 't', commitSha: 'abc1234', branch: 'main', ancestors: [], buildKey: 'k', fetchFn: fakeFetch }))
      .rejects.toThrow(/Could not reach http:\/\/localhost:8333 \(ECONNREFUSED\)\. This is where screenshots are uploaded/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('--fail-on-changes outcome', () => {
  it('passes with no changes or all approved, fails otherwise', async () => {
    const { outcomeFor } = await import('../src/upload.ts');
    const url = 'https://snapwise.example.com/builds/b1';
    expect(outcomeFor({ status: 'passed', counts: {}, reviewUrl: url })).toEqual({ ok: true, message: 'No visual changes.' });
    expect(outcomeFor({ status: 'approved', counts: { changed: 3, new: 1 }, reviewUrl: url })).toMatchObject({ ok: true, message: 'All 4 visual changes are approved.' });
    const review = outcomeFor({ status: 'changes', counts: { pending: 24 }, reviewUrl: url });
    expect(review.ok).toBe(false);
    expect(review.message).toBe(`24 visual changes to review. Review: ${url} After you approve them, re-run this job.`);
    expect(outcomeFor({ status: 'rejected', counts: { rejected: 1 }, reviewUrl: url })).toMatchObject({ ok: false, message: expect.stringContaining('1 visual change rejected') });
    expect(outcomeFor({ status: 'failed', counts: {}, reviewUrl: url }).ok).toBe(false);
    expect(outcomeFor({ status: 'diffing', counts: {}, reviewUrl: url })).toMatchObject({ ok: false, message: expect.stringContaining('did not finish in time') });
  });
});

describe('stableScreenshot', () => {
  it('keeps taking screenshots until two in a row match', async () => {
    const { PNG } = await import('pngjs');
    const { stableScreenshot } = await import('../src/capture.ts');
    const img = (v: number) => { const p = new PNG({ width: 2, height: 2 }); p.data.fill(v); return PNG.sync.write(p); };
    const frames = [img(10), img(20), img(30), img(30), img(40)];
    let taken = 0;
    const shot = await stableScreenshot(async () => frames[taken++]);
    expect(taken).toBe(4);
    expect(shot.equals(img(30))).toBe(true);
  });

  it('gives up after a few tries and uses the last screenshot', async () => {
    const { PNG } = await import('pngjs');
    const { stableScreenshot } = await import('../src/capture.ts');
    let n = 0;
    const shot = await stableScreenshot(async () => { const p = new PNG({ width: 1, height: 1 }); p.data.fill(n++); return PNG.sync.write(p); });
    expect(n).toBe(5);
    expect(PNG.sync.read(shot).data[0]).toBe(4);
  });
});
