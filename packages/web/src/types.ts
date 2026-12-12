export type Permission = 'none' | 'read' | 'write';
export type BuildStatus = 'uploading' | 'diffing' | 'passed' | 'changes' | 'approved' | 'rejected' | 'failed';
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
}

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
  latestBuild?: BuildSummary | null;
}

export interface BuildDetail {
  build: BuildSummary & { storybookUrl: string | null; error: string | null; shardTotal: number; shardsCompleted: number };
  base: { id: string; number: number; commitSha: string; branch: string } | null;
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
