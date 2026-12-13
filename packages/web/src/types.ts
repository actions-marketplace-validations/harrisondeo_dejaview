export type Permission = 'none' | 'read' | 'write';
export type BuildStatus = 'uploading' | 'diffing' | 'passed' | 'changes' | 'approved' | 'rejected' | 'failed' | 'superseded';
export type Decision = 'pending' | 'approved' | 'rejected';

export interface Me {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  auth: 'github' | 'dev';
}

export interface BuildCounts {
  snapshots: number;
  changed: number;
  new: number;
  removed: number;
  pending: number;
  approved: number;
  rejected: number;
  a11yNew: number;
  a11yPending: number;
  a11yAccepted: number;
  a11yRejected: number;
  a11yWarnings: number;
  errorsNew: number;
  errorsPending: number;
  errorsAccepted: number;
  errorsRejected: number;
  errorsWarnings: number;
}

/** What a check's new problems do: nothing, show as warnings, or need review. */
export type CheckMode = 'off' | 'warn' | 'fail';
/** The checks besides screenshots: accessibility, and errors while a story loads. */
export type IssueKind = 'a11y' | 'errors';

export interface BuildSummary {
  id: string;
  number: number;
  status: BuildStatus;
  commitSha: string;
  branch: string;
  prNumber: number | null;
  createdAt: string;
  completedAt: string | null;
  counts: BuildCounts;
}

export interface Project {
  id: string;
  name: string;
  repo: string | null;
  defaultBranch: string;
  permission: Permission;
  a11yMode: CheckMode;
  errorsMode: CheckMode;
  /** Colour difference, 0 to 1, below which a pixel counts as the same. */
  threshold: number;
  /** Changes smaller than this percent of the pixels are ignored. */
  minChangedPercent: number;
  /** May make a new upload token and delete the project. Only on the project page. */
  canManage?: boolean;
  /** Repository admins can change settings. Only on the project page. */
  canEditSettings?: boolean;
  /** Who may change settings on this server. Only on the project page. */
  settingsAccess?: 'read' | 'write' | 'admin';
  latestBuild?: BuildSummary | null;
}

export interface BuildDetail {
  build: BuildSummary & { storybookUrl: string | null; storybookHosted?: boolean; error: string | null; shardTotal: number; shardsCompleted: number; a11yMode: CheckMode | null; errorsMode: CheckMode | null };
  base: { id: string; number: number; commitSha: string; branch: string } | null;
  supersededBy: { id: string; number: number } | null;
  project: Project;
}

export interface Region { x: number; y: number; width: number; height: number }

export interface Diff {
  id: string;
  storyId: string;
  title: string;
  name: string;
  viewport: string;
  kind: 'changed' | 'new' | 'removed';
  changedPercent: number;
  regions: Region[];
  width: number;
  height: number;
  decision: Decision;
  autoApproved: boolean;
  decidedBy: string | null;
  decidedAt: string | null;
  urls: { base: string | null; head: string | null; diff: string | null; mask: string | null; heatmap?: string | null };
}

/** An accessibility problem, or a story error (then `rule` is its type and `target` its message). */
export interface Issue {
  id: string;
  storyId: string;
  title: string;
  name: string;
  viewport: string;
  rule: string;
  impact: 'minor' | 'moderate' | 'serious' | 'critical' | null;
  help: string;
  helpUrl: string;
  target: string;
  html: string;
  box: Region | null;
  /** Needs a decision; otherwise it is a warning. */
  blocking: boolean;
  decision: Decision;
  autoApproved: boolean;
  decidedBy: string | null;
  decidedAt: string | null;
  /** The baseline already had it: shown for reference, never reviewed or counted. */
  known: boolean;
  image: { url: string; width: number; height: number } | null;
}

export type StatsPeriod = 'day' | 'week' | 'month';
export interface UsagePoint { start: string; builds: number; snapshots: number; imageBytes: number; diffBytes: number; storybookBytes: number }
export interface BranchUsage { branch: string; builds: number; snapshots: number; imageBytes: number; diffBytes: number; storybookBytes: number }
export interface ProjectStats {
  period: StatsPeriod;
  from: string;
  to: string;
  series: UsagePoint[];
  branches: BranchUsage[];
  stored: { builds: number; snapshots: number; images: number; imageBytes: number; diffBytes: number; unsized: number; storybookFiles: number; storybookBytes: number };
}
