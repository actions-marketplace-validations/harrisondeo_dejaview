import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { and, eq, max } from 'drizzle-orm';
import type { BuildCounts } from './builds.ts';
import type { Db } from './db/client.ts';
import { build, diff, project, type Build } from './db/schema.ts';
import { changesPhrase, COMMENT_MARKER, OLD_COMMENT_MARKER, commentBodyFor, issueFacts, warningsPhrase } from './github-comment.ts';

export const CHECK_NAME = 'Dejaview';

export interface GitHubChecksOptions {
  appId: string;
  /** The GitHub App's private key: PEM text, or the PEM file encoded as base64. */
  privateKey: string;
  /** Dejaview's public address, for the check's Details link. */
  publicUrl: string;
  /** Keep a summary comment on each pull request. Default true. */
  comments?: boolean;
  apiUrl?: string;
  fetchFn?: typeof fetch;
  log?: (msg: string) => void;
}

type CheckStatus = 'in_progress' | 'completed';
type Conclusion = 'success' | 'failure' | 'action_required' | 'cancelled';

export interface CheckState {
  status: CheckStatus;
  conclusion?: Conclusion;
  title: string;
  summary: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What the check on the pull request shows for a build. */
export function checkStateFor(b: Build, counts: BuildCounts, reviewUrl: string): CheckState {
  const changes = counts.changed + counts.new;
  const facts = [
    `${plural(counts.snapshots, 'snapshot')}`,
    counts.changed ? `${counts.changed} changed` : '',
    counts.new ? `${counts.new} new` : '',
    counts.removed ? `${counts.removed} removed` : '',
    issueFacts(counts),
  ].filter(Boolean).join(' · ');
  const warnings = warningsPhrase(counts);
  const warn = warnings ? ` · ${warnings}` : '';
  const link = `[Open the build in Dejaview](${reviewUrl})`;
  switch (b.status) {
    case 'uploading':
      return { status: 'in_progress', title: 'Uploading screenshots', summary: `Build #${b.number} is receiving screenshots.\n\n${link}` };
    case 'diffing':
      return { status: 'in_progress', title: 'Comparing screenshots', summary: `Build #${b.number} is being compared with its baseline.\n\n${link}` };
    case 'passed':
      return { status: 'completed', conclusion: 'success', title: `No visual changes${warn}`, summary: `Build #${b.number}: ${facts}.\n\n${link}` };
    case 'approved':
      return { status: 'completed', conclusion: 'success', title: `${cap(changesPhrase(changes, counts.a11yAccepted, counts.errorsAccepted))} approved${warn}`, summary: `Build #${b.number}: ${facts}. All changes are approved.\n\n${link}` };
    case 'changes':
      return {
        status: 'completed', conclusion: 'action_required', title: `${cap(changesPhrase(counts.pending, counts.a11yPending, counts.errorsPending))} to review`,
        summary: `Build #${b.number}: ${facts}.\n\nApprove or reject them in Dejaview. This check turns green when every one is approved.\n\n${link}`,
      };
    case 'rejected':
      return { status: 'completed', conclusion: 'failure', title: `${cap(changesPhrase(counts.rejected, counts.a11yRejected, counts.errorsRejected))} rejected`, summary: `Build #${b.number}: ${facts}. A reviewer rejected some changes.\n\n${link}` };
    case 'failed':
      return { status: 'completed', conclusion: 'failure', title: 'Dejaview could not process this build', summary: `${b.error ?? 'Unknown error'}\n\n${link}` };
    case 'superseded':
      // Cancelled, not skipped or neutral: those count as passing in a required check.
      return { status: 'completed', conclusion: 'cancelled', title: 'Replaced by a newer build', summary: `Build #${b.number} was replaced by a newer build of ${b.branch} before it was reviewed. Review the newest build instead.\n\n${link}` };
  }
}

function readKey(value: string): KeyObject {
  const pem = value.includes('BEGIN') ? value.replace(/\\n/g, '\n') : Buffer.from(value, 'base64').toString('utf8');
  return createPrivateKey(pem);
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

/**
 * Keeps a "Dejaview" check run on each build's commit in step with the
 * build's status, as the GitHub App. Problems with GitHub are logged, never
 * thrown: they must not stop an upload or a review.
 */
export class GitHubChecks {
  private readonly key: KeyObject;
  private readonly api: string;
  private readonly fetchFn: typeof fetch;
  private readonly log: (msg: string) => void;
  private readonly installations = new Map<string, number>();
  private readonly tokens = new Map<number, { token: string; until: number }>();
  /** One update at a time per build, so a check run is never created twice. */
  private readonly queues = new Map<string, Promise<void>>();
  /** One comment update at a time per pull request, so a comment is never posted twice. */
  private readonly commentQueues = new Map<string, Promise<void>>();
  /** Comment id per "owner/repo#pr". */
  private readonly commentIds = new Map<string, number>();
  /** Repositories where the app may not comment, so the hint is logged once. */
  private readonly noCommentAccess = new Set<string>();

  private appUrl: string | undefined;
  constructor(private readonly db: Db, private readonly options: GitHubChecksOptions) {
    this.key = readKey(options.privateKey);
    this.api = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.log = options.log ?? ((m) => console.warn(m));
  }

  /** A short-lived JWT that signs in as the GitHub App itself. */
  appJwt(now = Math.floor(Date.now() / 1000)): string {
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: this.options.appId }));
    const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(this.key);
    return `${header}.${payload}.${b64url(signature)}`;
  }

  private async github(path: string, init: { method?: string; token: string; body?: unknown }): Promise<Response> {
    return this.fetchFn(`${this.api}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${init.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'dejaview',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  }

  /** An installation token for the repository, cached until shortly before it expires. */
  private async tokenFor(repo: string): Promise<string | null> {
    let installation = this.installations.get(repo);
    if (installation === undefined) {
      const res = await this.github(`/repos/${repo}/installation`, { token: this.appJwt() });
      if (!res.ok) {
        this.log(`[checks] The GitHub App is not installed on ${repo} (GitHub answered ${res.status}). No check is shown for its builds.`);
        return null;
      }
      installation = ((await res.json()) as { id: number }).id;
      this.installations.set(repo, installation);
    }
    const cached = this.tokens.get(installation);
    if (cached && cached.until > Date.now()) return cached.token;
    const res = await this.github(`/app/installations/${installation}/access_tokens`, { method: 'POST', token: this.appJwt() });
    if (!res.ok) {
      this.installations.delete(repo);
      this.log(`[checks] Could not get a GitHub token for ${repo} (GitHub answered ${res.status}).`);
      return null;
    }
    const body = (await res.json()) as { token: string; expires_at: string };
    this.tokens.set(installation, { token: body.token, until: new Date(body.expires_at).getTime() - 5 * 60_000 });
    return body.token;
  }

  /** Whether the GitHub App is installed on the repository. Null if GitHub cannot be reached. */
  async installedOn(repo: string): Promise<boolean | null> {
    if (this.installations.has(repo)) return true;
    const res = await this.github(`/repos/${repo}/installation`, { token: this.appJwt() }).catch(() => null);
    if (!res) return null;
    if (res.status === 404) return false;
    if (!res.ok) return null;
    this.installations.set(repo, ((await res.json()) as { id: number }).id);
    return true;
  }

  /** Where people install the GitHub App, from GitHub's own record of it. Null if GitHub cannot be reached. */
  async installUrl(): Promise<string | null> {
    if (this.appUrl === undefined) {
      const res = await this.github('/app', { token: this.appJwt() }).catch(() => null);
      if (!res?.ok) {
        this.log(`[github] Could not read the GitHub App (GitHub answered ${res?.status ?? 'nothing'}). Check GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY.`);
        return null;
      }
      this.appUrl = ((await res.json()) as { html_url: string }).html_url;
    }
    return `${this.appUrl}/installations/new`;
  }

  /** Create or update the build's check run. Never throws. */
  sync(b: Build, counts: BuildCounts): Promise<void> {
    const check = this.serial(this.queues, b.id, () => this.syncNow(b.id, counts), `the check for build ${b.id}`);
    if (this.options.comments === false || b.prNumber == null) return check;
    const comment = this.serial(this.commentQueues, `${b.projectId}#${b.prNumber}`, () => this.syncComment(b.id, counts), `the comment for build ${b.id}`);
    return Promise.all([check, comment]).then(() => undefined);
  }

  /** Run `task` after the previous task with the same key. Logs errors, never throws. */
  private serial(queues: Map<string, Promise<void>>, key: string, task: () => Promise<void>, what: string): Promise<void> {
    const next = (queues.get(key) ?? Promise.resolve()).then(task).catch((err) => {
      this.log(`[checks] Could not update ${what}: ${err instanceof Error ? err.message : err}`);
    });
    queues.set(key, next);
    void next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
    return next;
  }

  /**
   * Create or update the summary comment on the build's pull request. Only the
   * newest build of the pull request writes it. A build without changes only
   * updates a comment that is already there, so quiet pull requests stay quiet.
   */
  private async syncComment(buildId: string, counts: BuildCounts): Promise<void> {
    const [row] = await this.db.select({ b: build, repo: project.repo }).from(build)
      .innerJoin(project, eq(project.id, build.projectId)).where(eq(build.id, buildId));
    if (!row?.repo || row.b.prNumber == null || ['uploading', 'diffing', 'superseded'].includes(row.b.status)) return;
    const [{ newest }] = await this.db.select({ newest: max(build.number) }).from(build)
      .where(and(eq(build.projectId, row.b.projectId), eq(build.prNumber, row.b.prNumber)));
    if (newest !== null && newest > row.b.number) return;
    const token = await this.tokenFor(row.repo);
    if (!token) return;

    const key = `${row.repo}#${row.b.prNumber}`;
    const diffs = await this.db.select().from(diff).where(eq(diff.buildId, row.b.id));
    const reviewUrl = `${this.options.publicUrl}/builds/${row.b.id}`;
    const body = commentBodyFor(row.b, counts, diffs, reviewUrl);
    let id = this.commentIds.get(key) ?? await this.findComment(row.repo, row.b.prNumber, token);
    if (id) {
      const res = await this.github(`/repos/${row.repo}/issues/comments/${id}`, { method: 'PATCH', token, body: { body } });
      if (res.ok) { this.commentIds.set(key, id); return; }
      if (res.status !== 404) throw new Error(`GitHub answered ${res.status} when updating the comment: ${(await res.text()).slice(0, 200)}`);
      id = undefined; // Someone deleted it: post a new one if there is something to say.
      this.commentIds.delete(key);
    }
    // Accessibility and story error warnings are worth a comment even when the build passed.
    if (row.b.status === 'passed' && !counts.a11yWarnings && !counts.errorsWarnings) return;
    const res = await this.github(`/repos/${row.repo}/issues/${row.b.prNumber}/comments`, { method: 'POST', token, body: { body } });
    if (res.status === 403) {
      if (!this.noCommentAccess.has(row.repo)) {
        this.noCommentAccess.add(row.repo);
        this.log(`[checks] The GitHub App may not comment on pull requests in ${row.repo}. Give it the "Pull requests: Read and write" permission and accept it on the installation, or set PR_COMMENTS=false.`);
      }
      return;
    }
    if (!res.ok) throw new Error(`GitHub answered ${res.status} when posting the comment: ${(await res.text()).slice(0, 200)}`);
    this.commentIds.set(key, ((await res.json()) as { id: number }).id);
  }

  /** Dejaview's comment on the pull request, if there is one. */
  private async findComment(repo: string, pr: number, token: string): Promise<number | undefined> {
    for (let page = 1; page <= 10; page++) {
      const res = await this.github(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`, { token });
      if (!res.ok) return undefined;
      const comments = (await res.json()) as { id: number; body?: string; performed_via_github_app?: { id: number } | null }[];
      const ours = comments.find((c) => (c.body?.startsWith(COMMENT_MARKER) || c.body?.startsWith(OLD_COMMENT_MARKER)) && String(c.performed_via_github_app?.id ?? this.options.appId) === this.options.appId);
      if (ours) return ours.id;
      if (comments.length < 100) return undefined;
    }
    return undefined;
  }

  private async syncNow(buildId: string, counts: BuildCounts): Promise<void> {
    // Read the newest state: the status may have moved on since the event.
    const [row] = await this.db.select({ b: build, repo: project.repo }).from(build)
      .innerJoin(project, eq(project.id, build.projectId)).where(eq(build.id, buildId));
    if (!row?.repo) return;
    const token = await this.tokenFor(row.repo);
    if (!token) return;
    const reviewUrl = `${this.options.publicUrl}/builds/${row.b.id}`;
    const state = checkStateFor(row.b, counts, reviewUrl);
    const body = {
      name: CHECK_NAME,
      head_sha: row.b.commitSha,
      status: state.status,
      ...(state.conclusion ? { conclusion: state.conclusion, completed_at: new Date().toISOString() } : {}),
      details_url: reviewUrl,
      external_id: row.b.id,
      output: { title: state.title, summary: state.summary },
    };
    if (row.b.checkRunId) {
      const res = await this.github(`/repos/${row.repo}/check-runs/${row.b.checkRunId}`, { method: 'PATCH', token, body });
      if (!res.ok) throw new Error(`GitHub answered ${res.status} when updating the check: ${(await res.text()).slice(0, 200)}`);
      return;
    }
    const res = await this.github(`/repos/${row.repo}/check-runs`, { method: 'POST', token, body });
    if (!res.ok) {
      const hint = res.status === 403 ? ' Give the GitHub App the "Checks: Read and write" permission, and accept it on the installation.' : '';
      throw new Error(`GitHub answered ${res.status} when creating the check.${hint} ${(await res.text()).slice(0, 200)}`);
    }
    const created = (await res.json()) as { id: number };
    await this.db.update(build).set({ checkRunId: String(created.id) }).where(eq(build.id, row.b.id));
  }
}
