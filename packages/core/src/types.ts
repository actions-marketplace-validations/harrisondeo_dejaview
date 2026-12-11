export interface StoryEntry {
  id: string;
  title: string;
  name: string;
  tags: string[];
}

export interface Viewport {
  name: string;
  width: number;
  height: number;
}

/** One captured screenshot, as written to a capture manifest. */
export interface SnapshotRecord {
  storyId: string;
  title: string;
  name: string;
  viewport: string;
  hash: string;
  file: string;
  width: number;
  height: number;
  flaky: boolean;
}

export interface CaptureManifest {
  version: 1;
  storybookUrl: string;
  capturedAt: string;
  snapshots: SnapshotRecord[];
}

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type DiffKind = 'unchanged' | 'changed' | 'new' | 'removed';
