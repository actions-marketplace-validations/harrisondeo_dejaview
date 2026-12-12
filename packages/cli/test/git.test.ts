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
