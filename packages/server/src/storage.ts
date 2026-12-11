import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import {
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** Where images live. S3 in production; a local folder for development and tests. */
export interface Storage {
  exists(key: string): Promise<boolean>;
  get(key: string): Promise<Buffer>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** A URL the CLI can PUT a PNG to without credentials. */
  presignPut(key: string, contentType: string, expiresInSec?: number): Promise<string>;
  /** A URL a browser can GET the object from. */
  presignGet(key: string, expiresInSec?: number): Promise<string>;
}

export const keys = {
  image: (hash: string) => `images/${hash.slice(0, 2)}/${hash}.png`,
  diff: (buildId: string, diffId: string) => `diffs/${buildId}/${diffId}.png`,
  mask: (buildId: string, diffId: string) => `masks/${buildId}/${diffId}.png`,
};

export interface S3StorageOptions {
  bucket: string;
  region: string;
  /** Only for S3-compatible stores; leave unset for AWS. */
  endpoint?: string;
  forcePathStyle?: boolean;
}

export class S3Storage implements Storage {
  private readonly client: S3Client;
  constructor(private readonly options: S3StorageOptions) {
    this.client = new S3Client({ region: options.region, endpoint: options.endpoint, forcePathStyle: options.forcePathStyle });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key }));
      return true;
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404 || (err as Error).name === 'NotFound') return false;
      throw err;
    }
  }

  async get(key: string): Promise<Buffer> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.options.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key }));
  }

  presignPut(key: string, contentType: string, expiresInSec = 900): Promise<string> {
    return getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.options.bucket, Key: key, ContentType: contentType }), { expiresIn: expiresInSec });
  }

  presignGet(key: string, expiresInSec = 3600): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.options.bucket, Key: key }), { expiresIn: expiresInSec });
  }
}

/**
 * Stores objects in a local folder. Presigned URLs point at the API's
 * /api/local-storage route and carry an HMAC signature and expiry, like S3's.
 */
export class FsStorage implements Storage {
  private readonly root: string;
  constructor(dir: string, private readonly publicUrl: string, private readonly secret: string) {
    this.root = resolve(dir);
  }

  private path(key: string): string {
    const p = normalize(join(this.root, key));
    if (!p.startsWith(this.root + sep)) throw new Error(`Invalid storage key: ${key}`);
    return p;
  }

  async exists(key: string): Promise<boolean> {
    return (await stat(this.path(key)).catch(() => null))?.isFile() ?? false;
  }

  get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  private sign(op: 'get' | 'put', key: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${op}\n${key}\n${exp}`).digest('hex');
  }

  private url(op: 'get' | 'put', key: string, expiresInSec: number): string {
    const exp = Math.floor(Date.now() / 1000) + expiresInSec;
    return `${this.publicUrl}/api/local-storage/${key}?op=${op}&exp=${exp}&sig=${this.sign(op, key, exp)}`;
  }

  async presignPut(key: string, _contentType: string, expiresInSec = 900): Promise<string> {
    return this.url('put', key, expiresInSec);
  }

  async presignGet(key: string, expiresInSec = 3600): Promise<string> {
    return this.url('get', key, expiresInSec);
  }

  verify(op: 'get' | 'put', key: string, exp: string | undefined, sig: string | undefined): boolean {
    const expNum = Number(exp);
    if (!sig || !Number.isFinite(expNum) || expNum < Date.now() / 1000) return false;
    const expected = Buffer.from(this.sign(op, key, expNum));
    const given = Buffer.from(sig);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}
