import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, lt } from 'drizzle-orm';
import type { Db } from './db/client.ts';
import { session, type Project, type Session } from './db/schema.ts';
import { HttpError } from './errors.ts';

export type Permission = 'none' | 'read' | 'write';

export interface GitHubUser {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  token: string | null;
}

/** How people sign in and what they may do with a project. */
export interface AuthProvider {
  kind: 'github' | 'dev';
  /** Where to send the browser to sign in. */
  loginUrl(state: string, callbackUrl: string): string;
  /** Turn the callback's code into a user. */
  handleCallback(code: string, callbackUrl: string): Promise<GitHubUser>;
  permission(s: Session, proj: Project): Promise<Permission>;
  /** May change the project's settings: an admin of its repository. Without this, anyone with write access may. */
  isAdmin?(s: Session, proj: Project): Promise<boolean>;
  /** Repositories where the GitHub App is installed that the person can see. GitHub sign-in only. */
  repos?(s: Session): Promise<RepoChoice[]>;
  /** A repository's details, if the person may add it as a project (they must be an admin). GitHub sign-in only. */
  repoForNewProject?(s: Session, repo: string): Promise<RepoChoice>;
  /** A repository's details as GitHub has them now, seen by the person. GitHub sign-in only. */
  repoDetails?(s: Session, repo: string): Promise<RepoChoice>;
  /** The repository's page. GitHub sign-in only. */
  repoUrl?(repo: string): string;
}

export interface RepoChoice {
  /** "owner/name" */
  fullName: string;
  id: number;
  defaultBranch: string;
  private: boolean;
  /** Only admins of a repository can add it as a project. */
  admin: boolean;
}

interface GitHubRepo {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
  permissions?: { admin?: boolean };
}

const repoChoice = (r: GitHubRepo): RepoChoice => ({
  fullName: r.full_name, id: r.id, defaultBranch: r.default_branch, private: r.private, admin: !!r.permissions?.admin,
});

/** Pages GitHub lists to at most; 100 items each. */
const MAX_PAGES = 10;

const SESSION_DAYS = 14;

/** Encrypts GitHub tokens at rest with AES-256-GCM, keyed from SESSION_SECRET. */
export class TokenCipher {
  private readonly key: Buffer;
  constructor(secret: string) {
    // "snapwise" is the old name. Keep it: changing it would break links and sign-ins already handed out.
    this.key = createHash('sha256').update(`snapwise-token:${secret}`).digest();
  }
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
  }
  decrypt(sealed: string): string | null {
    try {
      const [iv, tag, data] = sealed.split('.').map((p) => Buffer.from(p, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}

export async function createSession(db: Db, user: GitHubUser, cipher: TokenCipher): Promise<Session> {
  const [row] = await db.insert(session).values({
    id: randomBytes(32).toString('base64url'),
    userLogin: user.login,
    userName: user.name,
    avatarUrl: user.avatarUrl,
    githubToken: user.token ? cipher.encrypt(user.token) : null,
    expiresAt: new Date(Date.now() + SESSION_DAYS * 86_400_000),
  }).returning();
  return row;
}

export async function findSession(db: Db, id: string | undefined): Promise<Session | null> {
  if (!id) return null;
  const [row] = await db.select().from(session).where(and(eq(session.id, id), gt(session.expiresAt, new Date())));
  return row ?? null;
}

export async function deleteSession(db: Db, id: string): Promise<void> {
  await db.delete(session).where(eq(session.id, id));
}

export async function deleteExpiredSessions(db: Db): Promise<void> {
  await db.delete(session).where(lt(session.expiresAt, new Date()));
}

/** Local development: signing in needs no GitHub, and everyone can approve. */
export class DevAuth implements AuthProvider {
  readonly kind = 'dev' as const;
  constructor(private readonly user = 'dev') {}
  loginUrl(state: string, callbackUrl: string): string {
    return `${callbackUrl}?code=dev&state=${encodeURIComponent(state)}`;
  }
  async handleCallback(): Promise<GitHubUser> {
    return { login: this.user, name: 'Local developer', avatarUrl: null, token: null };
  }
  async permission(): Promise<Permission> {
    return 'write';
  }
}

export interface GitHubAuthOptions {
  clientId: string;
  clientSecret: string;
  apiUrl?: string;
  webUrl?: string;
  fetchFn?: typeof fetch;
  /** How long a permission answer is reused, in ms. */
  cacheMs?: number;
}

/**
 * GitHub OAuth (the GitHub App's own client id and secret work here). Repo
 * permissions come from GET /repos/{owner}/{repo} with the user's token:
 * push access can approve, pull access can view.
 */
export class GitHubAuth implements AuthProvider {
  readonly kind = 'github' as const;
  private readonly cache = new Map<string, { value: Permission; admin: boolean; until: number }>();
  private readonly api: string;
  private readonly web: string;
  private readonly fetchFn: typeof fetch;
  constructor(private readonly options: GitHubAuthOptions & { cipher: TokenCipher }) {
    this.api = options.apiUrl ?? 'https://api.github.com';
    this.web = options.webUrl ?? 'https://github.com';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  loginUrl(state: string, callbackUrl: string): string {
    const q = new URLSearchParams({ client_id: this.options.clientId, redirect_uri: callbackUrl, state, allow_signup: 'false' });
    return `${this.web}/login/oauth/authorize?${q}`;
  }

  async handleCallback(code: string, callbackUrl: string): Promise<GitHubUser> {
    const tokenRes = await this.fetchFn(`${this.web}/login/oauth/access_token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: this.options.clientId, client_secret: this.options.clientSecret, code, redirect_uri: callbackUrl }),
    });
    const tokenBody = (await tokenRes.json()) as { access_token?: string; error_description?: string };
    if (!tokenBody.access_token) throw new Error(`GitHub sign-in failed: ${tokenBody.error_description ?? tokenRes.status}`);
    const userRes = await this.fetchFn(`${this.api}/user`, { headers: this.headers(tokenBody.access_token) });
    if (!userRes.ok) throw new Error(`Could not read the GitHub user (${userRes.status})`);
    const user = (await userRes.json()) as { login: string; name: string | null; avatar_url: string | null };
    return { login: user.login, name: user.name, avatarUrl: user.avatar_url, token: tokenBody.access_token };
  }

  async permission(s: Session, proj: Project): Promise<Permission> {
    return (await this.access(s, proj)).value;
  }

  async isAdmin(s: Session, proj: Project): Promise<boolean> {
    return (await this.access(s, proj)).admin;
  }

  private async access(s: Session, proj: Project): Promise<{ value: Permission; admin: boolean }> {
    const token = s.githubToken ? this.options.cipher.decrypt(s.githubToken) : null;
    if (!proj.repo || !token) return { value: 'none', admin: false };
    const key = `${s.id}\u0000${proj.repo}`;
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) return hit;
    const res = await this.fetchFn(`${this.api}/repos/${proj.repo}`, { headers: this.headers(token) });
    // GitHub App user tokens expire (8 hours by default). Ask the person to sign in again.
    if (res.status === 401) throw new HttpError(401, 'Your GitHub sign-in has expired. Sign in again.');
    let value: Permission = 'none';
    let admin = false;
    if (res.ok) {
      const body = (await res.json()) as { permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; pull?: boolean } };
      const p = body.permissions ?? {};
      value = p.admin || p.maintain || p.push ? 'write' : p.pull ? 'read' : 'none';
      admin = !!p.admin;
    } else {
      // GitHub answers 404 when the user, or the GitHub App, cannot see the repository.
      console.warn(`[github] ${s.userLogin} cannot see ${proj.repo} (GitHub answered ${res.status}), so project "${proj.name}" is hidden for them. `
        + `If they should see it: install the Dejaview GitHub App on ${proj.repo}, and check the project's repository name.`);
    }
    // Remember "no access" only briefly, so fixing the app installation shows up quickly.
    const ttl = value === 'none' ? 30_000 : this.options.cacheMs ?? 5 * 60_000;
    const entry = { value, admin, until: Date.now() + ttl };
    this.cache.set(key, entry);
    return entry;
  }

  private userToken(s: Session): string {
    const token = s.githubToken ? this.options.cipher.decrypt(s.githubToken) : null;
    if (!token) throw new HttpError(401, 'Sign in with GitHub again.');
    return token;
  }

  private async get<T>(path: string, token: string): Promise<T> {
    const res = await this.fetchFn(`${this.api}${path}`, { headers: this.headers(token) });
    if (res.status === 401) throw new HttpError(401, 'Your GitHub sign-in has expired. Sign in again.');
    if (!res.ok) throw new HttpError(502, `GitHub answered ${res.status} for ${path.split('?')[0]}`);
    return (await res.json()) as T;
  }

  async repos(s: Session): Promise<RepoChoice[]> {
    const token = this.userToken(s);
    const out = new Map<string, RepoChoice>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { installations } = await this.get<{ installations: { id: number }[] }>(`/user/installations?per_page=100&page=${page}`, token);
      for (const inst of installations) {
        for (let rp = 1; rp <= MAX_PAGES; rp++) {
          const { repositories } = await this.get<{ repositories: GitHubRepo[] }>(`/user/installations/${inst.id}/repositories?per_page=100&page=${rp}`, token);
          for (const r of repositories) out.set(r.full_name.toLowerCase(), repoChoice(r));
          if (repositories.length < 100) break;
        }
      }
      if (installations.length < 100) break;
    }
    return [...out.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  async repoForNewProject(s: Session, repo: string): Promise<RepoChoice> {
    const choice = await this.repoDetails(s, repo);
    if (!choice.admin) throw new HttpError(403, `Only admins of ${choice.fullName} can add it to Dejaview.`);
    return choice;
  }

  repoUrl(repo: string): string {
    return `${this.web}/${repo}`;
  }

  async repoDetails(s: Session, repo: string): Promise<RepoChoice> {
    const token = this.userToken(s);
    const res = await this.fetchFn(`${this.api}/repos/${repo}`, { headers: this.headers(token) });
    if (res.status === 401) throw new HttpError(401, 'Your GitHub sign-in has expired. Sign in again.');
    if (res.status === 404) throw new HttpError(404, `GitHub cannot find ${repo}, or the Dejaview GitHub App is not installed on it.`);
    if (!res.ok) throw new HttpError(502, `GitHub answered ${res.status} for ${repo}`);
    return repoChoice((await res.json()) as GitHubRepo);
  }

  private headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'dejaview' };
  }
}
