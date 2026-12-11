import { FsStorage, S3Storage, type Storage } from './storage.ts';

export interface Config {
  databaseUrl: string;
  port: number;
  publicUrl: string;
  storage: Storage;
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
 */
export function loadConfig(env = process.env): Config {
  const port = Number(env.PORT ?? 3000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
  const kind = env.STORAGE ?? 's3';
  const storage = kind === 'fs'
    ? new FsStorage(env.FS_STORAGE_DIR ?? '.vt/storage', publicUrl, required('SIGNING_SECRET'))
    : new S3Storage({ bucket: required('S3_BUCKET'), region: required('AWS_REGION'), endpoint: env.S3_ENDPOINT, forcePathStyle: !!env.S3_ENDPOINT });
  return { databaseUrl: required('DATABASE_URL'), port, publicUrl, storage };
}
