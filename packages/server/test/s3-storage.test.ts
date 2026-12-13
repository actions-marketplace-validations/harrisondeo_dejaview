import { describe, expect, it } from 'vitest';
import { S3Storage } from '../src/storage.ts';

/**
 * Runs against a real S3-compatible server when TEST_S3_ENDPOINT is set, for
 * example the SeaweedFS service from deploy/docker-compose.yml:
 *   TEST_S3_ENDPOINT=http://localhost:8333 AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... npm test
 */
const endpoint = process.env.TEST_S3_ENDPOINT;

// A fresh self-hosted store can be slow on its first write, so allow more time.
describe.skipIf(!endpoint)('S3Storage against a real S3 server', { timeout: 30_000 }, () => {
  const storage = new S3Storage({
    bucket: process.env.TEST_S3_BUCKET ?? 'dejaview-test',
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint,
    publicEndpoint: endpoint,
    forcePathStyle: true,
  });
  const key = `test/${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
  const body = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);

  it('creates the bucket when it is missing', async () => {
    expect(['created', 'exists']).toContain(await storage.ensureBucket(10_000));
    expect(await storage.ensureBucket(10_000)).toBe('exists');
  });

  it('uploads through a signed link, like the CLI does', async () => {
    expect(await storage.exists(key)).toBe(false);
    const url = await storage.presignPut(key, 'image/png');
    const res = await fetch(url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body });
    expect(res.status, await res.text()).toBe(200);
    expect(await storage.exists(key)).toBe(true);
  });

  it('downloads through a signed link, like the browser does', async () => {
    const res = await fetch(await storage.presignGet(key));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);
  });

  it('reads, writes, lists and deletes directly', async () => {
    const other = `${key}.copy`;
    await storage.put(other, body, 'image/png');
    expect(new Uint8Array(await storage.get(other))).toEqual(body);
    expect((await storage.list(key)).sort()).toEqual([key, other]);
    await storage.delete(other);
    await storage.delete(key);
    expect(await storage.exists(key)).toBe(false);
  });
});
