import { execFileSync } from 'node:child_process';

// stderr is captured, not shown: some lookups fail on purpose (for example, no parent on the first commit).
const git = (args: string[], cwd?: string) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export interface GitInfo {
  commitSha: string;
  branch: string;
  ancestors: string[];
  /** Set when the baseline cannot be found from git, with what to do about it. */
  warning?: string;
}

/**
 * Commit info for a build. On a PR branch, ancestors start at the merge-base
 * with the base branch; on the base branch itself, at the parent commit.
 */
export function gitInfo(options: { baseBranch?: string; cwd?: string; depth?: number } = {}): GitInfo {
  const depth = String(options.depth ?? 50);
  const commitSha = git(['rev-parse', 'HEAD'], options.cwd);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], options.cwd);
  let start = 'HEAD~1';
  let warning: string | undefined;
  if (options.baseBranch && branch !== options.baseBranch) {
    const base = options.baseBranch;
    const exists = (ref: string) => { try { git(['rev-parse', '--verify', '--quiet', ref], options.cwd); return true; } catch { return false; } };
    const ref = exists(`origin/${base}`) ? `origin/${base}` : exists(base) ? base : null;
    try {
      if (!ref) throw new Error('missing');
      start = git(['merge-base', ref, 'HEAD'], options.cwd);
    } catch {
      warning = `Could not find where this branch starts from ${base}. Dejaview will compare with no baseline. `
        + `In CI, check out the full history (for example fetch-depth: 0), or pass --ancestors.`;
      return { commitSha, branch, ancestors: [], warning };
    }
  }
  let ancestors: string[] = [];
  try {
    ancestors = git(['rev-list', '--first-parent', '-n', depth, start], options.cwd).split('\n').filter(Boolean);
  } catch {
    ancestors = []; // first commit: no parent
  }
  return { commitSha, branch, ancestors, warning };
}
