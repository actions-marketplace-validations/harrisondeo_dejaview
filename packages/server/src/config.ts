import { fileURLToPath } from 'node:url';
import { DevAuth, GitHubAuth, TokenCipher, type AuthProvider } from './session.ts';
import { createHash } from 'node:crypto';
import { iamPassword, type PasswordFn } from './db/iam.ts';
import { FsStorage, ProxyStorage, S3Storage, type Storage } from './storage.ts';

export interface Config {
  databaseUrl: string;
  /** Set with DATABASE_IAM_AUTH=true: makes an RDS IAM login token for each new connection. */
  databasePassword?: PasswordFn;
  port: number;
  publicUrl: string;
  storage: Storage;
  /** The store itself, without proxy mode: used to create the bucket. */
  bucketStorage: Storage;
  /** Create the S3 bucket during `migrate`. */
  createBucket: boolean;
  auth: AuthProvider;
  cipher: TokenCipher;
  webDir: string;
  /** Set when the GitHub App can post checks. */
  githubApp: { appId: string; privateKey: string } | null;
  /** With the GitHub App: keep a summary comment on each pull request. */
  prComments: boolean;
  /** Days to keep builds and their screenshots. 0 keeps everything. */
  retentionDays: number;
  /** Signs short-lived upload tokens for GitHub Actions (from SESSION_SECRET). */
  ciSecret: string;
  /** Who may change a project's settings: anyone who can see the repository, push to it, or administer it. */
  settingsAccess: SettingsAccess;
}

export type SettingsAccess = 'read' | 'write' | 'admin';


/**
 * Environment:
 *   DATABASE_URL       postgres://user:pass@host:5432/db
 *   DATABASE_IAM_AUTH  "true" to sign in to Amazon RDS with IAM instead of a password.
 *                      DATABASE_URL then has no password, and needs sslmode=verify-full and sslrootcert.
 *   PORT               default 3000
 *   PUBLIC_URL         default http://localhost:PORT
 *   STORAGE            "s3" (default) or "fs"
 *   S3_BUCKET, AWS_REGION                         for STORAGE=s3 (credentials from the usual AWS chain)
 *   S3_ENDPOINT, S3_PUBLIC_ENDPOINT               only for self-hosted S3 servers
 *   S3_CREATE_BUCKET   "true" to create the bucket during `migrate` (self-hosted S3)
 *   STORAGE_LINKS      "direct" (default): browsers and CI use S3's own signed links.
 *                      "proxy": they use Dejaview's links, and S3 can stay private.
 *   FS_STORAGE_DIR                                for STORAGE=fs
 *   SIGNING_SECRET     optional key for Dejaview's own links (default: derived from SESSION_SECRET)
 *   SESSION_SECRET     encrypts stored GitHub tokens and signs upload tokens (at least 32 characters)
 *   AUTH               "github" (default) or "dev" (no sign-in check; local only)
 *   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET        for AUTH=github (the GitHub App's OAuth credentials)
 *   GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY         optional: show a "Dejaview" check on pull requests.
 *                      The key is the GitHub App's .pem file, as text or base64.
 *   PR_COMMENTS        "true" (default) or "false": with the GitHub App, keep a comment on each
 *                      pull request that lists the changed stories.
 *   RETENTION_DAYS     days to keep builds and their screenshots (default 30; 0 keeps everything).
 *                      The current baseline of the default branch is always kept.
 *   SETTINGS_ACCESS    who may change a project's settings, such as accessibility checks:
 *                      "read" (anyone who can see the repository), "write" (default: anyone who
 *                      can push to it) or "admin" (repository admins only)
 *   WEB_DIR            built review app, default packages/web/dist
 */
/** Shortest SESSION_SECRET or SIGNING_SECRET the server accepts. */
export const MIN_SECRET_LENGTH = 32;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`Missing setting ${name}. Set it in the environment or in .env`);
    return value;
  };
  // SESSION_SECRET signs upload tokens and encrypts GitHub tokens: a short or
  // example value would let others make their own upload tokens.
  const secret = (name: string): string => {
    const value = required(name);
    if (value.length < MIN_SECRET_LENGTH) {
      throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters. Make one with: openssl rand -hex 32`);
    }
    if (env.AUTH !== 'dev' && /change-me|replace-with/i.test(value)) {
      throw new Error(`${name} is still the example value. Make one with: openssl rand -hex 32`);
    }
    return value;
  };
  const port = Number(env.PORT ?? 3000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
  const kind = env.STORAGE ?? 's3';
  // Key for Dejaview's own signed links. Derived from SESSION_SECRET unless set.
  // "snapwise" is the old name. Keep it: changing it would break links and sign-ins already handed out.
  const signingSecret = () => (env.SIGNING_SECRET ? secret('SIGNING_SECRET')
    : createHash('sha256').update(`snapwise-links:${secret('SESSION_SECRET')}`).digest('hex'));
  const links = env.STORAGE_LINKS ?? 'direct';
  if (links !== 'direct' && links !== 'proxy') throw new Error('STORAGE_LINKS must be "direct" or "proxy"');
  let storage: Storage;
  if (kind === 'fs') {
    storage = new FsStorage(env.FS_STORAGE_DIR ?? '.dejaview/storage', publicUrl, signingSecret());
  } else {
    const s3 = new S3Storage({
      bucket: required('S3_BUCKET'),
      region: required('AWS_REGION'),
      // Empty means AWS S3, so one Compose file can serve both AWS and a self-hosted store.
      endpoint: env.S3_ENDPOINT || undefined,
      publicEndpoint: env.S3_PUBLIC_ENDPOINT || undefined,
      forcePathStyle: !!env.S3_ENDPOINT,
    });
    storage = links === 'proxy' ? new ProxyStorage(s3, publicUrl, signingSecret()) : s3;
  }
  const cipher = new TokenCipher(secret('SESSION_SECRET'));
  const auth: AuthProvider = env.AUTH === 'dev'
    ? new DevAuth(env.DEV_USER ?? 'dev')
    : new GitHubAuth({ clientId: required('GITHUB_CLIENT_ID'), clientSecret: required('GITHUB_CLIENT_SECRET'), cipher });
  const webDir = env.WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
  const createBucket = env.S3_CREATE_BUCKET === 'true';
  const s3Inner = storage instanceof ProxyStorage ? storage.inner : storage;
  if (!!env.GITHUB_APP_ID !== !!env.GITHUB_APP_PRIVATE_KEY) {
    throw new Error('Set both GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY to show checks on pull requests, or neither');
  }
  const githubApp = env.GITHUB_APP_ID ? { appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY! } : null;
  const retentionDays = Number(env.RETENTION_DAYS ?? 30);
  if (!Number.isInteger(retentionDays) || retentionDays < 0) throw new Error('RETENTION_DAYS must be a whole number of days (0 keeps everything)');
  const prComments = (env.PR_COMMENTS ?? 'true') !== 'false';
  const settingsAccess = (env.SETTINGS_ACCESS || 'write') as SettingsAccess;
  if (!['read', 'write', 'admin'].includes(settingsAccess)) throw new Error('SETTINGS_ACCESS must be "read", "write" or "admin"');
  const databaseUrl = required('DATABASE_URL');
  const databasePassword = env.DATABASE_IAM_AUTH === 'true' ? iamPassword(databaseUrl, env.AWS_REGION) : undefined;
  return { settingsAccess, databaseUrl, databasePassword, port, publicUrl, storage, bucketStorage: s3Inner, createBucket, auth, cipher, webDir, githubApp, prComments, retentionDays, ciSecret: secret('SESSION_SECRET') };
}
