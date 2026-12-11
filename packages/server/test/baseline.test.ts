import { describe, expect, it } from 'vitest';
import { selectBaseBuild, statusFromDecisions, type BaseCandidate } from '../src/baseline.ts';

const b = (id: string, number: number, commitSha: string, status: BaseCandidate['status']): BaseCandidate => ({ id, number, commitSha, status });

describe('selectBaseBuild', () => {
  it('returns null when no ancestor has an accepted build', () => {
    expect(selectBaseBuild(['c3', 'c2'], [b('x', 1, 'c2', 'changes')])).toBeNull();
  });

  it('takes the nearest ancestor that has an accepted build', () => {
    const builds = [b('old', 1, 'c1', 'passed'), b('mid', 2, 'c2', 'approved')];
    expect(selectBaseBuild(['c3', 'c2', 'c1'], builds)?.id).toBe('mid');
  });

  it('skips builds that are not accepted and keeps walking back', () => {
    const builds = [b('rej', 3, 'c2', 'rejected'), b('fail', 4, 'c2', 'failed'), b('ok', 1, 'c1', 'passed')];
    expect(selectBaseBuild(['c2', 'c1'], builds)?.id).toBe('ok');
  });

  it('takes the newest accepted build when one commit has several', () => {
    const builds = [b('first', 5, 'c1', 'passed'), b('rerun', 7, 'c1', 'passed')];
    expect(selectBaseBuild(['c1'], builds)?.id).toBe('rerun');
  });

  it('never picks the build itself', () => {
    expect(selectBaseBuild(['c1'], [b('self', 1, 'c1', 'passed')], 'self')).toBeNull();
  });

  it('ignores builds still running (rebased branch where the old base is in progress)', () => {
    const builds = [b('running', 9, 'c5', 'diffing'), b('done', 2, 'c4', 'passed')];
    expect(selectBaseBuild(['c5', 'c4'], builds)?.id).toBe('done');
  });
});

describe('statusFromDecisions', () => {
  it('maps decision counts to a build status', () => {
    expect(statusFromDecisions({ pending: 0, approved: 0, rejected: 0, reviewedChanges: 0 })).toBe('passed');
    expect(statusFromDecisions({ pending: 2, approved: 1, rejected: 0, reviewedChanges: 1 })).toBe('changes');
    expect(statusFromDecisions({ pending: 0, approved: 3, rejected: 0, reviewedChanges: 3 })).toBe('approved');
    expect(statusFromDecisions({ pending: 1, approved: 0, rejected: 1, reviewedChanges: 0 })).toBe('rejected');
  });
});
