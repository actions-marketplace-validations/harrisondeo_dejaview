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
  /**
   * Accessibility problems axe-core found in the story. Missing when the
   * check did not run: turned off for the story, or with --no-a11y.
   */
  a11y?: A11yResult;
  /**
   * Errors while the story loaded: uncaught errors, console errors and
   * failed requests. Missing when the check did not run: turned off for the
   * story, or with --no-errors.
   */
  errors?: StoryError[];
}

export type StoryErrorType = 'uncaught-error' | 'console-error' | 'request-failed';

/** One error while a story loaded. */
export interface StoryError {
  type: StoryErrorType;
  /** The error message, or the address of the failed request. Stories are compared by this. */
  message: string;
  /** More about it: where it came from, the stack, or why the request failed. */
  detail?: string;
}

/** Severity, as axe-core reports it. */
export type A11yImpact = 'minor' | 'moderate' | 'serious' | 'critical';

/** One element that breaks a rule. */
export interface A11yNode {
  /** CSS selector for the element, from axe-core. With frames, the parts are joined with " >>> ". */
  target: string;
  /** The element's HTML, shortened. */
  html: string;
  /** Where the element is in the screenshot, in screenshot pixels. Missing when it is not on it. */
  box?: Region;
}

/** One broken rule, with the elements that break it. */
export interface A11yViolation {
  /** axe-core rule id, such as "color-contrast". */
  rule: string;
  impact: A11yImpact | null;
  /** What the rule asks for, in a sentence. */
  help: string;
  helpUrl: string;
  nodes: A11yNode[];
}

export interface A11yResult {
  violations: A11yViolation[];
  /**
   * The story is marked as a known problem in Storybook (parameters.a11y.test
   * is "todo"): its problems are shown, but never fail a build.
   */
  todo?: boolean;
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
