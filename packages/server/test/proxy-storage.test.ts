import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, type Services } from '../src/builds.ts';
import { loadConfig } from '../src/config.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { InlineQueue } from '../src/queue.ts';
import { ProxyStorage, keys, type Storage } from '../src/storage.ts';
import { BLUE, DB_URL, GREEN, dbReachable, makeCapture, resetDatabase } from './helpers.ts';

/** A private store nobody outside the server can reach, like S3 inside Docker. */
class MemoryStorage implements Storage {
  readonly objects = new Map<string, Uint8Array>();
  async exists(key: string) { return this.objects.has(key); }
  async size(key: string) { return this.objects.get(key)?.length ?? null; }
  async get(key: string) { return Buffer.from(this.objects.get(key)!); }
  async put(key: string, body: Uint8Array) { this.objects.set(key, body); }
  async delete(key: string) { this.objects.delete(key); }
  async list(prefix: string) { return [...this.objects.keys()].filter((k) => k.startsWith(prefix)); }
  async presignPut(): Promise<string> { throw new Error('the private store must never hand out links'); }
  async presignGet(): Promise<string> { throw new Error('the private store must never hand out links'); }
}

const enabled = await dbReachable();

describe.skipIf(!enabled)('proxy mode: the store stays private', () => {
  let work: string;
  let database: Database;
  let server: ServerType;
  let base: string;
  let svc: Services;
  let queue: InlineQueue;
  const inner = new MemoryStorage();

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-proxy-'));
    await resetDatabase();
    await runMigrations(DB_URL);
    database = connect(DB_URL);
    let handler: (req: Request) => Response | Promise<Response> = () => new Response('starting', { status: 503 });
    server = serve({ fetch: (req) => handler(req), port: 0 });
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    svc = { db: database.db, storage: new ProxyStorage(inner, base, 'link-secret'), queue: { enqueueDiff: async () => undefined } };
    queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    handler = createApp(svc).fetch;
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('uploads through Dejaview into the private store, and compares from it', async () => {
    const { token } = await createProject(svc.db, { name: 'web', repo: 'acme/web' });
    const send = async (colour: typeof BLUE, commit: string, extra: { branch?: string; pr?: number; ancestors?: string[] } = {}) => {
      const dir = await makeCapture(join(work, commit), { 'button--primary': colour });
      const r = await upload({ dir, apiUrl: base, token, commitSha: commit, branch: extra.branch ?? 'main', prNumber: extra.pr, ancestors: extra.ancestors ?? [], buildKey: commit });
      await queue.idle();
      return r;
    };
    await send(BLUE, 'aaa0001');
    const pr = await send(GREEN, 'bbb0001', { branch: 'f', pr: 1, ancestors: ['aaa0001'] });
    const status = await fetch(`${base}/api/ci/builds/${pr.id}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json());
    expect(status.build.status).toBe('changes');
    expect([...inner.objects.keys()].filter((k) => k.startsWith('images/'))).toHaveLength(2);
    expect([...inner.objects.keys()].some((k) => k.startsWith('masks/'))).toBe(true);
  });

  it('serves images through signed links, and refuses bad ones', async () => {
    const [key] = [...inner.objects.keys()].filter((k) => k.startsWith('images/'));
    const link = await svc.storage.presignGet(key);
    expect(link.startsWith(`${base}/api/storage/`)).toBe(true);
    const ok = await fetch(link);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect((await fetch(link.replace(/sig=[0-9a-f]+/, 'sig=00'))).status).toBe(403);
    // A download link cannot be used to upload (overwrite) the image.
    expect((await fetch(link, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })).status).toBe(403);
    expect((await fetch(`${base}/api/storage/${key}`)).status).toBe(403);
  });

  it('refuses uploads over 25 MB', async () => {
    const link = await svc.storage.presignPut(keys.image('f'.repeat(64)), 'image/png');
    const res = await fetch(link, { method: 'PUT', body: new Uint8Array(26 * 1024 * 1024) });
    expect(res.status).toBe(413);
    expect(await svc.storage.exists(keys.image('f'.repeat(64)))).toBe(false);
  });
});

describe('STORAGE_LINKS setting', () => {
  const env = { DATABASE_URL: 'postgres://x', SESSION_SECRET: 'test-session-secret-0123456789abcdef', AUTH: 'dev', STORAGE: 's3', S3_BUCKET: 'dejaview', AWS_REGION: 'us-east-1', S3_ENDPOINT: 'http://s3:8333', AWS_ACCESS_KEY_ID: 'k', AWS_SECRET_ACCESS_KEY: 'v', PUBLIC_URL: 'https://dejaview.example.com' };

  it('proxy: links point at Dejaview, never at the store', async () => {
    const config = loadConfig({ ...env, STORAGE_LINKS: 'proxy' });
    expect(config.storage).toBeInstanceOf(ProxyStorage);
    expect(new URL(await config.storage.presignPut('images/ab/x.png', 'image/png')).origin).toBe('https://dejaview.example.com');
  });

  it('direct (default): links point at the store', async () => {
    const config = loadConfig(env);
    expect(new URL(await config.storage.presignGet('images/ab/x.png')).host).toBe('s3:8333');
  });

  it('rejects other values', () => {
    expect(() => loadConfig({ ...env, STORAGE_LINKS: 'tunnel' })).toThrow('STORAGE_LINKS');
  });
});
