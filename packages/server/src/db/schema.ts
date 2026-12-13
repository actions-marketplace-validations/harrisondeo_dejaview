import { sql } from 'drizzle-orm';
import type { A11yImpact, A11yResult, StoryError } from '@dejaview/core';
import {
  bigint, bigserial, boolean, date, index, integer, jsonb, pgEnum, pgTable, primaryKey, real, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';

export const buildStatus = pgEnum('build_status', [
  'uploading', // shards still uploading
  'diffing', // all shards in, diff job queued or running
  'passed', // no changes
  'changes', // changes waiting for review
  'approved', // every change approved
  'rejected', // at least one change rejected
  'failed', // processing error
  'superseded', // a newer build of the same branch replaced it before it was reviewed
]);

export const diffKind = pgEnum('diff_kind', ['changed', 'new', 'removed']);
export const decision = pgEnum('decision', ['pending', 'approved', 'rejected']);
/** What a check's new problems do: nothing, show as warnings, or need review like visual changes. */
export const checkMode = pgEnum('check_mode', ['off', 'warn', 'fail']);
/** Which check found an issue: accessibility, or errors while the story loaded. */
export const issueKind = pgEnum('issue_kind', ['a11y', 'errors']);

export const project = pgTable('project', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  repo: text('repo'),
  defaultBranch: text('default_branch').notNull().default('main'),
  tokenHash: text('token_hash').notNull().unique(),
  threshold: real('threshold').notNull().default(0.1),
  minChangedPercent: real('min_changed_percent').notNull().default(0),
  githubInstallationId: integer('github_installation_id'),
  /** GitHub's id for the repository. Guards token-free CI uploads if the name is reused. */
  githubRepoId: bigint('github_repo_id', { mode: 'number' }),
  a11yMode: checkMode('a11y_mode').notNull().default('warn'),
  errorsMode: checkMode('errors_mode').notNull().default('warn'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const build = pgTable('build', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => project.id, { onDelete: 'cascade' }),
  number: integer('number').notNull(),
  buildKey: text('build_key').notNull(),
  commitSha: text('commit_sha').notNull(),
  branch: text('branch').notNull(),
  prNumber: integer('pr_number'),
  ancestors: text('ancestors').array().notNull().default(sql`'{}'::text[]`),
  baseBuildId: uuid('base_build_id'),
  /** The newer build of the same branch that replaced this one, when its status is superseded. */
  supersededBy: uuid('superseded_by'),
  status: buildStatus('status').notNull().default('uploading'),
  shardTotal: integer('shard_total').notNull().default(1),
  shardsCompleted: integer('shards_completed').array().notNull().default(sql`'{}'::int[]`),
  storybookUrl: text('storybook_url'),
  /** When Dejaview started hosting this build's Storybook. Null when the build has none. */
  storybookHostedAt: timestamp('storybook_hosted_at', { withTimezone: true }),
  checkRunId: text('check_run_id'),
  /** The project's settings when the build was compared. Null for builds made before each check existed. */
  a11yMode: checkMode('a11y_mode'),
  errorsMode: checkMode('errors_mode'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('build_project_key').on(t.projectId, t.buildKey),
  uniqueIndex('build_project_number').on(t.projectId, t.number),
  index('build_project_commit').on(t.projectId, t.commitSha),
  index('build_project_pr').on(t.projectId, t.prNumber),
  index('build_created').on(t.createdAt),
]);

/** One stored PNG, addressed by its SHA-256. Shared by every snapshot that has the same pixels. */
export const image = pgTable('image', {
  hash: text('hash').primaryKey(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  /** File size. Null for images stored before sizes were kept, until the server fills it in. */
  bytes: bigint('bytes', { mode: 'number' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Last time a build used this image. Cleanup only removes images unused for a while. */
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
});

export const snapshot = pgTable('snapshot', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  buildId: uuid('build_id').notNull().references(() => build.id, { onDelete: 'cascade' }),
  storyId: text('story_id').notNull(),
  title: text('title').notNull(),
  name: text('name').notNull(),
  viewport: text('viewport').notNull(),
  imageHash: text('image_hash').notNull().references(() => image.hash),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  flaky: boolean('flaky').notNull().default(false),
  /** What axe-core found. Null when the check did not run. */
  a11y: jsonb('a11y').$type<A11yResult>(),
  /** Null when the errors were not collected. */
  errors: jsonb('errors').$type<StoryError[]>(),
}, (t) => [
  uniqueIndex('snapshot_build_story_viewport').on(t.buildId, t.storyId, t.viewport),
  index('snapshot_image').on(t.imageHash),
]);

export interface Region { x: number; y: number; width: number; height: number }

/** Only snapshots that differ from the base get a row; unchanged ones are counted, not stored. */
export const diff = pgTable('diff', {
  id: uuid('id').primaryKey().defaultRandom(),
  buildId: uuid('build_id').notNull().references(() => build.id, { onDelete: 'cascade' }),
  storyId: text('story_id').notNull(),
  title: text('title').notNull(),
  name: text('name').notNull(),
  viewport: text('viewport').notNull(),
  kind: diffKind('kind').notNull(),
  baseHash: text('base_hash'),
  headHash: text('head_hash'),
  compared: boolean('compared').notNull().default(false),
  changedPercent: real('changed_percent').notNull().default(0),
  regions: jsonb('regions').$type<Region[]>().notNull().default([]),
  width: integer('width'),
  height: integer('height'),
  decision: decision('decision').notNull().default('pending'),
  autoApproved: boolean('auto_approved').notNull().default(false),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  /** Size of the diff, mask and heatmap images together. Null until they are written. */
  bytes: bigint('bytes', { mode: 'number' }),
}, (t) => [
  uniqueIndex('diff_build_story_viewport').on(t.buildId, t.storyId, t.viewport),
  index('diff_story_head').on(t.storyId, t.viewport, t.headHash),
  index('diff_base_hash').on(t.baseHash),
  index('diff_head_hash').on(t.headHash),
]);

/**
 * A problem that is new in a build, in one story at one viewport. Problems
 * the base build already had get no row.
 * - a11y: one rule broken by one element. `target` is the element.
 * - errors: one error while the story loaded. `rule` is its type, `target`
 *   its message or address, `html` more about it.
 */
export const issue = pgTable('issue', {
  id: uuid('id').primaryKey().defaultRandom(),
  buildId: uuid('build_id').notNull().references(() => build.id, { onDelete: 'cascade' }),
  kind: issueKind('kind').notNull(),
  storyId: text('story_id').notNull(),
  title: text('title').notNull(),
  name: text('name').notNull(),
  viewport: text('viewport').notNull(),
  rule: text('rule').notNull(),
  impact: text('impact').$type<A11yImpact>(),
  help: text('help').notNull(),
  helpUrl: text('help_url').notNull(),
  target: text('target').notNull(),
  html: text('html').notNull(),
  box: jsonb('box').$type<Region>(),
  /** Needs a decision before the build passes: the project fails on new problems, and (accessibility) the story is not marked "todo". */
  blocking: boolean('blocking').notNull(),
  decision: decision('decision').notNull().default('pending'),
  autoApproved: boolean('auto_approved').notNull().default(false),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('issue_key').on(t.buildId, t.kind, t.storyId, t.viewport, t.rule, t.target),
  index('issue_story').on(t.storyId, t.viewport, t.rule),
]);

/**
 * One file of a hosted Storybook, addressed by its SHA-256. Shared by every
 * build that has the same file, like screenshots.
 */
export const storybookFile = pgTable('storybook_file', {
  hash: text('hash').primaryKey(),
  bytes: bigint('bytes', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Last time a build used this file. Cleanup only removes files unused for a while. */
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Which file is at which path in a build's hosted Storybook. */
export const buildStorybookFile = pgTable('build_storybook_file', {
  buildId: uuid('build_id').notNull().references(() => build.id, { onDelete: 'cascade' }),
  /** Relative to the Storybook folder, with forward slashes, for example "assets/main.js". */
  path: text('path').notNull(),
  hash: text('hash').notNull().references(() => storybookFile.hash),
}, (t) => [
  primaryKey({ columns: [t.buildId, t.path] }),
  index('build_storybook_file_hash').on(t.hash),
]);

export const review = pgTable('review', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  diffId: uuid('diff_id').notNull().references(() => diff.id, { onDelete: 'cascade' }),
  decision: decision('decision').notNull(),
  userLogin: text('user_login').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Usage totals per project, day (UTC, of the build's start) and branch. Kept
 * apart from builds so the history stays after cleanup removes old builds.
 */
export const usage = pgTable('usage', {
  projectId: uuid('project_id').notNull().references(() => project.id, { onDelete: 'cascade' }),
  day: date('day', { mode: 'string' }).notNull(),
  branch: text('branch').notNull(),
  builds: integer('builds').notNull().default(0),
  snapshots: integer('snapshots').notNull().default(0),
  /** Screenshots stored for the first time. */
  imageBytes: bigint('image_bytes', { mode: 'number' }).notNull().default(0),
  /** Diff, mask and heatmap images. */
  diffBytes: bigint('diff_bytes', { mode: 'number' }).notNull().default(0),
  /** Hosted Storybook files stored for the first time. */
  storybookBytes: bigint('storybook_bytes', { mode: 'number' }).notNull().default(0),
}, (t) => [primaryKey({ columns: [t.projectId, t.day, t.branch] })]);

export type Project = typeof project.$inferSelect;
export type Build = typeof build.$inferSelect;
export type Snapshot = typeof snapshot.$inferSelect;
export type Diff = typeof diff.$inferSelect;
export type Issue = typeof issue.$inferSelect;
export type IssueKind = Issue['kind'];
export type CheckMode = Project['a11yMode'];
export type BuildStatus = Build['status'];

/** A signed-in person. The cookie holds only the random id. */
export const session = pgTable('session', {
  id: text('id').primaryKey(),
  userLogin: text('user_login').notNull(),
  userName: text('user_name'),
  avatarUrl: text('avatar_url'),
  /** GitHub user token, used to check repo permissions. Null in dev auth. */
  githubToken: text('github_token'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => [index('session_expires').on(t.expiresAt)]);

export type Session = typeof session.$inferSelect;
