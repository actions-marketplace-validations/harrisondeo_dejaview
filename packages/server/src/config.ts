import { fileURLToPath } from 'node:url';
import { DevAuth, GitHubAuth, TokenCipher, type AuthProvider } from './session.ts';
import { FsStorage, S3Storage, type Storage } from './storage.ts';

export interface Config {
  databaseUrl: string;
  port: number;
  publicUrl: string;
  storage: Storage;
  auth: AuthProvider;
  cipher: TokenCipher;
  webDir: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

/**
 * Environment:
 *   DATABASE_URL       postgres://user:pass@host:5432/db
 *   PORT               default 3000
 *   PUBLIC_URL         default http://localhost:PORT
 *   STORAGE            "s3" (default) or "fs"
 *   S3_BUCKET, AWS_REGION, optional S3_ENDPOINT   for STORAGE=s3 (credentials from the usual AWS chain)
 *   FS_STORAGE_DIR, SIGNING_SECRET                for STORAGE=fs
 *   SESSION_SECRET     encrypts stored GitHub tokens (any long random string)
 *   AUTH               "github" (default) or "dev" (no sign-in check; local only)
 *   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET        for AUTH=github (the GitHub App's OAuth credentials)
 *   WEB_DIR            built review app, default packages/web/dist
 */
export function loadConfig(env = process.env): Config {
  const port = Number(env.PORT ?? 3000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
  const kind = env.STORAGE ?? 's3';
  const storage = kind === 'fs'
    ? new FsStorage(env.FS_STORAGE_DIR ?? '.snapwise/storage', publicUrl, required('SIGNING_SECRET'))
    : new S3Storage({ bucket: required('S3_BUCKET'), region: required('AWS_REGION'), endpoint: env.S3_ENDPOINT, forcePathStyle: !!env.S3_ENDPOINT });
  const cipher = new TokenCipher(required('SESSION_SECRET'));
  const auth: AuthProvider = env.AUTH === 'dev'
    ? new DevAuth(env.DEV_USER ?? 'dev')
    : new GitHubAuth({ clientId: required('GITHUB_CLIENT_ID'), clientSecret: required('GITHUB_CLIENT_SECRET'), cipher });
  const webDir = env.WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
  return { databaseUrl: required('DATABASE_URL'), port, publicUrl, storage, auth, cipher, webDir };
}
