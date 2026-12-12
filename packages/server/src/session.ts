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
}

const SESSION_DAYS = 14;

/** Encrypts GitHub tokens at rest with AES-256-GCM, keyed from SESSION_SECRET. */
export class TokenCipher {
  private readonly key: Buffer;
  constructor(secret: string) {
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
  private readonly cache = new Map<string, { value: Permission; until: number }>();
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
    const token = s.githubToken ? this.options.cipher.decrypt(s.githubToken) : null;
    if (!proj.repo || !token) return 'none';
    const key = `${s.id}\u0000${proj.repo}`;
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const res = await this.fetchFn(`${this.api}/repos/${proj.repo}`, { headers: this.headers(token) });
    // GitHub App user tokens expire (8 hours by default). Ask the person to sign in again.
    if (res.status === 401) throw new HttpError(401, 'Your GitHub sign-in has expired. Sign in again.');
    let value: Permission = 'none';
    if (res.ok) {
      const body = (await res.json()) as { permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; pull?: boolean } };
      const p = body.permissions ?? {};
      value = p.admin || p.maintain || p.push ? 'write' : p.pull ? 'read' : 'none';
    } else {
      // GitHub answers 404 when the user, or the GitHub App, cannot see the repository.
      console.warn(`[github] ${s.userLogin} cannot see ${proj.repo} (GitHub answered ${res.status}), so project "${proj.name}" is hidden for them. `
        + `If they should see it: install the Snapwise GitHub App on ${proj.repo}, and check the project's repository name.`);
    }
    // Remember "no access" only briefly, so fixing the app installation shows up quickly.
    const ttl = value === 'none' ? 30_000 : this.options.cacheMs ?? 5 * 60_000;
    this.cache.set(key, { value, until: Date.now() + ttl });
    return value;
  }

  private headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'snapwise' };
  }
}
