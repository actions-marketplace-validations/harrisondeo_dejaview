import type { BuildStatus } from './db/schema.ts';

export const ACCEPTED: BuildStatus[] = ['passed', 'approved'];

export interface BaseCandidate {
  id: string;
  number: number;
  commitSha: string;
  status: BuildStatus;
}

/**
 * Pick the base build: walk the ancestor commits nearest first and take the
 * newest accepted build on the first commit that has one.
 */
export function selectBaseBuild<T extends BaseCandidate>(ancestors: string[], candidates: T[], excludeId?: string): T | null {
  for (const sha of ancestors) {
    const onCommit = candidates
      .filter((b) => b.commitSha === sha && b.id !== excludeId && ACCEPTED.includes(b.status))
      .sort((a, b) => b.number - a.number);
    if (onCommit.length) return onCommit[0];
  }
  return null;
}

export interface DiffDecisionCounts {
  pending: number;
  approved: number;
  rejected: number;
  /** Diffs approved by a person or carried forward, not counting automatic baseline or removal approvals. */
  reviewedChanges: number;
}

/** Status of a processed build from the decisions on its diffs. */
export function statusFromDecisions(counts: DiffDecisionCounts): BuildStatus {
  if (counts.rejected > 0) return 'rejected';
  if (counts.pending > 0) return 'changes';
  if (counts.reviewedChanges > 0) return 'approved';
  return 'passed';
}
