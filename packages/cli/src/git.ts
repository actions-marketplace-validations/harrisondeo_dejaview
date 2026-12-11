import { execFileSync } from 'node:child_process';

const git = (args: string[], cwd?: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

export interface GitInfo {
  commitSha: string;
  branch: string;
  ancestors: string[];
}

/**
 * Commit info for a build. On a PR branch, ancestors start at the merge-base
 * with the base branch; on the base branch itself, at the parent commit.
 */
export function gitInfo(options: { baseBranch?: string; cwd?: string; depth?: number } = {}): GitInfo {
  const depth = String(options.depth ?? 50);
  const commitSha = git(['rev-parse', 'HEAD'], options.cwd);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], options.cwd);
  let start: string;
  if (options.baseBranch && branch !== options.baseBranch) {
    const ref = git(['rev-parse', '--verify', '--quiet', `origin/${options.baseBranch}`], options.cwd) ? `origin/${options.baseBranch}` : options.baseBranch;
    start = git(['merge-base', ref, 'HEAD'], options.cwd);
  } else {
    start = 'HEAD~1';
  }
  let ancestors: string[] = [];
  try {
    ancestors = git(['rev-list', '--first-parent', '-n', depth, start], options.cwd).split('\n').filter(Boolean);
  } catch {
    ancestors = []; // first commit: no parent
  }
  return { commitSha, branch, ancestors };
}
