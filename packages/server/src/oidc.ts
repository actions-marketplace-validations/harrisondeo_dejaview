import { createHmac, createPublicKey, createVerify, timingSafeEqual, type KeyObject } from 'node:crypto';
import { HttpError } from './errors.ts';

/** GitHub Actions' OpenID Connect issuer. */
export const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';

/** The claims Dejaview reads from a GitHub Actions ID token. */
export interface GitHubClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  iat?: number;
  nbf?: number;
  /** "owner/name" */
  repository: string;
  repository_id: string;
  ref?: string;
  run_id?: string;
}

export interface OidcVerifierOptions {
  /** Accepted audience: Dejaview's public address. */
  audience: string;
  issuer?: string;
  fetchFn?: typeof fetch;
  /** Allowed clock difference, in seconds. */
  skewSeconds?: number;
}

const decodePart = (part: string): Record<string, unknown> => {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(401, 'The GitHub ID token is not a valid JWT');
  }
};

/**
 * Checks GitHub Actions ID tokens: the signature against GitHub's published
 * keys (cached, fetched again for an unknown key id), the issuer, the
 * audience and the times.
 */
export class GitHubOidcVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private readonly issuer: string;
  private readonly fetchFn: typeof fetch;
  constructor(private readonly options: OidcVerifierOptions) {
    this.issuer = options.issuer ?? GITHUB_ISSUER;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async loadKeys(): Promise<void> {
    const res = await this.fetchFn(`${this.issuer}/.well-known/jwks`);
    if (!res.ok) throw new HttpError(502, `Could not read GitHub's signing keys (GitHub answered ${res.status})`);
    const body = (await res.json()) as { keys?: (Record<string, unknown> & { kid?: string; kty?: string })[] };
    const keys = new Map<string, KeyObject>();
    for (const jwk of body.keys ?? []) {
      if (jwk.kid && jwk.kty === 'RSA') keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' } as Parameters<typeof createPublicKey>[0]));
    }
    this.keys = keys;
    this.fetchedAt = Date.now();
  }

  private async keyFor(kid: string): Promise<KeyObject> {
    const age = Date.now() - this.fetchedAt;
    // GitHub rotates keys: fetch again hourly, or for a new key id at most once a minute.
    if (age > 3600_000 || (!this.keys.has(kid) && age > 60_000)) await this.loadKeys();
    const key = this.keys.get(kid);
    if (!key) throw new HttpError(401, 'The GitHub ID token is signed with an unknown key');
    return key;
  }

  async verify(jwt: string, now = Math.floor(Date.now() / 1000)): Promise<GitHubClaims> {
    const parts = jwt.split('.');
    if (parts.length !== 3) throw new HttpError(401, 'The GitHub ID token is not a valid JWT');
    const header = decodePart(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new HttpError(401, 'The GitHub ID token must use RS256');
    const key = await this.keyFor(header.kid);
    const ok = createVerify('RSA-SHA256').update(`${parts[0]}.${parts[1]}`).verify(key, Buffer.from(parts[2], 'base64url'));
    if (!ok) throw new HttpError(401, 'The GitHub ID token has a bad signature');

    const claims = decodePart(parts[1]) as unknown as GitHubClaims;
    const skew = this.options.skewSeconds ?? 60;
    if (claims.iss !== this.issuer) throw new HttpError(401, `The ID token is not from GitHub Actions (issuer ${String(claims.iss)})`);
    const audience = this.options.audience.replace(/\/+$/, '');
    const auds = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).map((a) => String(a).replace(/\/+$/, ''));
    if (!auds.includes(audience)) {
      throw new HttpError(401, `The ID token is for "${auds.join(', ')}", but this server is ${audience}. `
        + 'Set the action\'s api-url to the same address as the server\'s PUBLIC_URL.');
    }
    if (typeof claims.exp !== 'number' || claims.exp + skew < now) throw new HttpError(401, 'The GitHub ID token has expired');
    if (typeof claims.nbf === 'number' && claims.nbf - skew > now) throw new HttpError(401, 'The GitHub ID token is not valid yet');
    if (typeof claims.iat === 'number' && claims.iat - skew > now) throw new HttpError(401, 'The GitHub ID token was issued in the future');
    if (typeof claims.repository !== 'string' || !claims.repository.includes('/')) throw new HttpError(401, 'The GitHub ID token has no repository');
    return claims;
  }
}

/** Lifetime of the upload token from an exchange. */
export const CI_TOKEN_SECONDS = 2 * 3600;
const PREFIX = 'swt_';

export interface CiTokenPayload {
  /** Project id. */
  p: string;
  /** Expiry, seconds since 1970. */
  exp: number;
  /** The repository and workflow the token was made for, for logs. */
  sub: string;
}

// "snapwise" is the old name. Keep it: changing it would break links and sign-ins already handed out.
const sign = (secret: string, data: string) => createHmac('sha256', `snapwise-ci:${secret}`).update(data).digest();

/** A short-lived token for one project's CI routes, signed by the server. Nothing is stored. */
export function signCiToken(secret: string, payload: CiTokenPayload): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${PREFIX}${data}.${sign(secret, data).toString('base64url')}`;
}

export const isCiToken = (token: string) => token.startsWith(PREFIX);

/** The payload of a valid, unexpired token, or null. */
export function verifyCiToken(secret: string, token: string, now = Math.floor(Date.now() / 1000)): CiTokenPayload | null {
  if (!isCiToken(token)) return null;
  const [data, sig] = token.slice(PREFIX.length).split('.');
  if (!data || !sig) return null;
  const want = sign(secret, data);
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as CiTokenPayload;
    return typeof payload.p === 'string' && typeof payload.exp === 'number' && payload.exp > now ? payload : null;
  } catch {
    return null;
  }
}
