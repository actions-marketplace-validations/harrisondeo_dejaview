import { fileURLToPath } from 'node:url';
import { DevAuth, GitHubAuth, TokenCipher, type AuthProvider } from './session.ts';
import { FsStorage, S3Storage, type Storage } from './storage.ts';

export interface Config {
  databaseUrl: string;
  port: number;
  publicUrl: string;
  storage: Storage;
  /** Create the S3 bucket during `migrate`. */
  createBucket: boolean;
  auth: AuthProvider;
  cipher: TokenCipher;
  webDir: string;
}


/**
 * Environment:
 *   DATABASE_URL       postgres://user:pass@host:5432/db
 *   PORT               default 3000
 *   PUBLIC_URL         default http://localhost:PORT
 *   STORAGE            "s3" (default) or "fs"
 *   S3_BUCKET, AWS_REGION                         for STORAGE=s3 (credentials from the usual AWS chain)
 *   S3_ENDPOINT, S3_PUBLIC_ENDPOINT               only for self-hosted S3 servers
 *   S3_CREATE_BUCKET   "true" to create the bucket during `migrate` (self-hosted S3)
 *   FS_STORAGE_DIR, SIGNING_SECRET                for STORAGE=fs
 *   SESSION_SECRET     encrypts stored GitHub tokens (any long random string)
 *   AUTH               "github" (default) or "dev" (no sign-in check; local only)
 *   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET        for AUTH=github (the GitHub App's OAuth credentials)
 *   WEB_DIR            built review app, default packages/web/dist
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`Missing setting ${name}. Set it in the environment or in .env`);
    return value;
  };
  const port = Number(env.PORT ?? 3000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
  const kind = env.STORAGE ?? 's3';
  const storage = kind === 'fs'
    ? new FsStorage(env.FS_STORAGE_DIR ?? '.snapwise/storage', publicUrl, required('SIGNING_SECRET'))
    : new S3Storage({
      bucket: required('S3_BUCKET'),
      region: required('AWS_REGION'),
      // Empty means AWS S3, so one Compose file can serve both AWS and a self-hosted store.
      endpoint: env.S3_ENDPOINT || undefined,
      publicEndpoint: env.S3_PUBLIC_ENDPOINT || undefined,
      forcePathStyle: !!env.S3_ENDPOINT,
    });
  const cipher = new TokenCipher(required('SESSION_SECRET'));
  const auth: AuthProvider = env.AUTH === 'dev'
    ? new DevAuth(env.DEV_USER ?? 'dev')
    : new GitHubAuth({ clientId: required('GITHUB_CLIENT_ID'), clientSecret: required('GITHUB_CLIENT_SECRET'), cipher });
  const webDir = env.WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
  const createBucket = env.S3_CREATE_BUCKET === 'true';
  return { databaseUrl: required('DATABASE_URL'), port, publicUrl, storage, createBucket, auth, cipher, webDir };
}
