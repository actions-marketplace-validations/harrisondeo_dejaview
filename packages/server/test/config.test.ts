import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { FsStorage, S3Storage } from '../src/storage.ts';

// Signing links needs some credentials; these are never sent anywhere.
process.env.AWS_ACCESS_KEY_ID ??= 'test-key';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test-secret';

const base = { DATABASE_URL: 'postgres://x', SESSION_SECRET: 'test-session-secret-0123456789abcdef', AUTH: 'dev' };

describe('loadConfig', () => {
  it('uses AWS S3 when S3_ENDPOINT is empty', async () => {
    const config = loadConfig({ ...base, STORAGE: 's3', S3_BUCKET: 'dejaview-screenshots', AWS_REGION: 'eu-west-2', S3_ENDPOINT: '', S3_PUBLIC_ENDPOINT: '' });
    expect(config.storage).toBeInstanceOf(S3Storage);
    const url = new URL(await config.storage.presignGet('images/ab/abc.png'));
    expect(url.host).toBe('dejaview-screenshots.s3.eu-west-2.amazonaws.com');
  });

  it('signs links with the public address of a self-hosted store', async () => {
    const config = loadConfig({ ...base, STORAGE: 's3', S3_BUCKET: 'b', AWS_REGION: 'us-east-1', S3_ENDPOINT: 'http://s3:8333', S3_PUBLIC_ENDPOINT: 'https://s3.example.com', S3_CREATE_BUCKET: 'true' });
    expect(new URL(await config.storage.presignGet('k.png')).origin).toBe('https://s3.example.com');
    expect(config.createBucket).toBe(true);
  });

  it('refuses a short or example SESSION_SECRET', () => {
    expect(() => loadConfig({ ...base, STORAGE: 'fs', SESSION_SECRET: 'short' })).toThrow(/at least 32 characters/);
    expect(() => loadConfig({ ...base, STORAGE: 'fs', SIGNING_SECRET: 'short' })).toThrow(/SIGNING_SECRET must be at least 32/);
    const github = { ...base, STORAGE: 'fs', AUTH: 'github', GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' };
    expect(() => loadConfig({ ...github, SESSION_SECRET: 'replace-with-openssl-rand-hex-32' })).toThrow(/example value/);
    expect(loadConfig({ ...github, SESSION_SECRET: 'a'.repeat(64) }).auth.kind).toBe('github');
  });

  it('uses a local folder with STORAGE=fs', () => {
    expect(loadConfig({ ...base, STORAGE: 'fs', SIGNING_SECRET: 'y'.repeat(32) }).storage).toBeInstanceOf(FsStorage);
  });

  it('keeps builds for 30 days unless RETENTION_DAYS says otherwise', () => {
    expect(loadConfig({ ...base, STORAGE: 'fs' }).retentionDays).toBe(30);
    expect(loadConfig({ ...base, STORAGE: 'fs', RETENTION_DAYS: '0' }).retentionDays).toBe(0);
    expect(() => loadConfig({ ...base, STORAGE: 'fs', RETENTION_DAYS: 'forever' })).toThrow('RETENTION_DAYS');
  });

  it('names the missing setting', () => {
    expect(() => loadConfig({ ...base, STORAGE: 's3', AWS_REGION: 'eu-west-2' })).toThrow('S3_BUCKET');
  });
});
