import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { BuildCounts } from './builds.ts';
import type { Db } from './db/client.ts';
import { build, project, type Build } from './db/schema.ts';

export const CHECK_NAME = 'Snapwise';

export interface GitHubChecksOptions {
  appId: string;
  /** The GitHub App's private key: PEM text, or the PEM file encoded as base64. */
  privateKey: string;
  /** Snapwise's public address, for the check's Details link. */
  publicUrl: string;
  apiUrl?: string;
  fetchFn?: typeof fetch;
  log?: (msg: string) => void;
}

type CheckStatus = 'in_progress' | 'completed';
type Conclusion = 'success' | 'failure' | 'action_required';

export interface CheckState {
  status: CheckStatus;
  conclusion?: Conclusion;
  title: string;
  summary: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What the check on the pull request shows for a build. */
export function checkStateFor(b: Build, counts: BuildCounts, reviewUrl: string): CheckState {
  const changes = counts.changed + counts.new;
  const facts = [
    `${plural(counts.snapshots, 'snapshot')}`,
    counts.changed ? `${counts.changed} changed` : '',
    counts.new ? `${counts.new} new` : '',
    counts.removed ? `${counts.removed} removed` : '',
  ].filter(Boolean).join(' · ');
  const link = `[Open the build in Snapwise](${reviewUrl})`;
  switch (b.status) {
    case 'uploading':
      return { status: 'in_progress', title: 'Uploading screenshots', summary: `Build #${b.number} is receiving screenshots.\n\n${link}` };
    case 'diffing':
      return { status: 'in_progress', title: 'Comparing screenshots', summary: `Build #${b.number} is being compared with its baseline.\n\n${link}` };
    case 'passed':
      return { status: 'completed', conclusion: 'success', title: 'No visual changes', summary: `Build #${b.number}: ${facts}.\n\n${link}` };
    case 'approved':
      return { status: 'completed', conclusion: 'success', title: `${plural(changes, 'change')} approved`, summary: `Build #${b.number}: ${facts}. All changes are approved.\n\n${link}` };
    case 'changes':
      return {
        status: 'completed', conclusion: 'action_required', title: `${plural(counts.pending, 'change')} to review`,
        summary: `Build #${b.number}: ${facts}.\n\nApprove or reject the changes in Snapwise. This check turns green when every change is approved.\n\n${link}`,
      };
    case 'rejected':
      return { status: 'completed', conclusion: 'failure', title: `${plural(counts.rejected, 'change')} rejected`, summary: `Build #${b.number}: ${facts}. A reviewer rejected some changes.\n\n${link}` };
    case 'failed':
      return { status: 'completed', conclusion: 'failure', title: 'Snapwise could not process this build', summary: `${b.error ?? 'Unknown error'}\n\n${link}` };
  }
}

function readKey(value: string): KeyObject {
  const pem = value.includes('BEGIN') ? value.replace(/\\n/g, '\n') : Buffer.from(value, 'base64').toString('utf8');
  return createPrivateKey(pem);
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

/**
 * Keeps a "Snapwise" check run on each build's commit in step with the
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
        'user-agent': 'snapwise',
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

  /** Create or update the build's check run. Never throws. */
  sync(b: Build, counts: BuildCounts): Promise<void> {
    const previous = this.queues.get(b.id) ?? Promise.resolve();
    const next = previous.then(() => this.syncNow(b.id, counts)).catch((err) => {
      this.log(`[checks] Could not update the check for build ${b.id}: ${err instanceof Error ? err.message : err}`);
    });
    this.queues.set(b.id, next);
    void next.finally(() => { if (this.queues.get(b.id) === next) this.queues.delete(b.id); });
    return next;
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
