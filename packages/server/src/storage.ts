import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import {
  CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** Where images live. S3 in production; a local folder for development and tests. */
export interface Storage {
  exists(key: string): Promise<boolean>;
  /** The object's size in bytes, or null when it does not exist. */
  size(key: string): Promise<number | null>;
  get(key: string): Promise<Buffer>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Keys that start with `prefix`. */
  list(prefix: string): Promise<string[]>;
  /** A URL the CLI can PUT a PNG to without credentials. */
  presignPut(key: string, contentType: string, expiresInSec?: number): Promise<string>;
  /** A URL a browser can GET the object from. */
  presignGet(key: string, expiresInSec?: number): Promise<string>;
}

export const keys = {
  image: (hash: string) => `images/${hash.slice(0, 2)}/${hash}.png`,
  /**
   * Where the CLI uploads a screenshot for one build. The server checks that
   * the file matches its hash before it moves it to `image`, so an upload can
   * never replace a screenshot that other builds share.
   */
  upload: (buildId: string, hash: string) => `uploads/${buildId}/${hash}.png`,
  uploads: (buildId: string) => `uploads/${buildId}/`,
  /** One file of a hosted Storybook. Shared by every build that has the same file. */
  storybookFile: (hash: string) => `storybook/${hash.slice(0, 2)}/${hash}`,
  /** Where the CLI uploads a Storybook file for one build, checked like screenshots before it moves. */
  storybookUpload: (buildId: string, hash: string) => `uploads/${buildId}/storybook/${hash}`,
  diff: (buildId: string, diffId: string) => `diffs/${buildId}/${diffId}.png`,
  mask: (buildId: string, diffId: string) => `masks/${buildId}/${diffId}.png`,
  heatmap: (buildId: string, diffId: string) => `heatmaps/${buildId}/${diffId}.png`,
};

export interface S3StorageOptions {
  bucket: string;
  region: string;
  /** Only for S3-compatible stores; leave unset for AWS. */
  endpoint?: string;
  /**
   * The address browsers and CI use to reach the store, when it is not the
   * same as `endpoint`. For example, inside Docker the server uses
   * http://s3:8333, but browsers use http://localhost:8333. Signed links use it.
   */
  publicEndpoint?: string;
  forcePathStyle?: boolean;
}

export class S3Storage implements Storage {
  private readonly client: S3Client;
  /** Signs links with the public address, so the signature matches what browsers send. */
  private readonly signer: S3Client;
  constructor(private readonly options: S3StorageOptions) {
    // Checksums only when required: with the SDK default, signed upload links
    // carry a checksum of an empty body, and every real upload then fails.
    const common = {
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.client = new S3Client({ ...common, endpoint: options.endpoint });
    this.signer = options.publicEndpoint ? new S3Client({ ...common, endpoint: options.publicEndpoint }) : this.client;
  }

  /**
   * Create the bucket if it does not exist. For self-hosted S3 servers. Waits
   * for the server to start, for up to `waitMs`.
   */
  async ensureBucket(waitMs = 60_000): Promise<'exists' | 'created'> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        await this.client.send(new HeadBucketCommand({ Bucket: this.options.bucket }));
        return 'exists';
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404) {
          await this.client.send(new CreateBucketCommand({ Bucket: this.options.bucket }));
          return 'created';
        }
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.size(key)) !== null;
  }

  async size(key: string): Promise<number | null> {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key }));
      return res.ContentLength ?? 0;
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404 || (err as Error).name === 'NotFound') return null;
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

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(new ListObjectsV2Command({ Bucket: this.options.bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of res.Contents ?? []) if (o.Key) out.push(o.Key);
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  presignPut(key: string, contentType: string, expiresInSec = 900): Promise<string> {
    return getSignedUrl(this.signer, new PutObjectCommand({ Bucket: this.options.bucket, Key: key, ContentType: contentType }), { expiresIn: expiresInSec });
  }

  presignGet(key: string, expiresInSec = 3600): Promise<string> {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.options.bucket, Key: key }), { expiresIn: expiresInSec });
  }
}

/**
 * Dejaview's own signed links, like S3's presigned URLs: they point at the
 * API's /api/storage route and carry an expiry and an HMAC signature.
 */
export class SignedLinks {
  constructor(private readonly publicUrl: string, private readonly secret: string) {}

  private sign(op: 'get' | 'put', key: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${op}\n${key}\n${exp}`).digest('hex');
  }

  url(op: 'get' | 'put', key: string, expiresInSec: number): string {
    const exp = Math.floor(Date.now() / 1000) + expiresInSec;
    return `${this.publicUrl}/api/storage/${key}?op=${op}&exp=${exp}&sig=${this.sign(op, key, exp)}`;
  }

  verify(op: 'get' | 'put', key: string, exp: string | undefined, sig: string | undefined): boolean {
    const expNum = Number(exp);
    if (!sig || !Number.isFinite(expNum) || expNum < Date.now() / 1000) return false;
    const expected = Buffer.from(this.sign(op, key, expNum));
    const given = Buffer.from(sig);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}

/** A store whose links go through the Dejaview API. The app serves /api/storage for it. */
export interface LinkedStorage extends Storage {
  readonly links: SignedLinks;
}

export function hasLinks(storage: Storage): storage is LinkedStorage {
  return (storage as Partial<LinkedStorage>).links instanceof SignedLinks;
}

/** Stores objects in a local folder. Links go through the Dejaview API. */
export class FsStorage implements LinkedStorage {
  private readonly root: string;
  readonly links: SignedLinks;
  constructor(dir: string, publicUrl: string, secret: string) {
    this.root = resolve(dir);
    this.links = new SignedLinks(publicUrl, secret);
  }

  private path(key: string): string {
    const p = normalize(join(this.root, key));
    if (!p.startsWith(this.root + sep)) throw new Error(`Invalid storage key: ${key}`);
    return p;
  }

  async exists(key: string): Promise<boolean> {
    return (await this.size(key)) !== null;
  }

  async size(key: string): Promise<number | null> {
    const st = await stat(this.path(key)).catch(() => null);
    return st?.isFile() ? st.size : null;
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

  async list(prefix: string): Promise<string[]> {
    const dir = prefix.endsWith('/') ? prefix : dirname(prefix) + '/';
    const files = await readdir(this.path(dir), { recursive: true, withFileTypes: true }).catch(() => []);
    return files.filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name).slice(this.root.length + 1).split(sep).join('/'))
      .filter((k) => k.startsWith(prefix));
  }

  async presignPut(key: string, _contentType: string, expiresInSec = 900): Promise<string> {
    return this.links.url('put', key, expiresInSec);
  }

  async presignGet(key: string, expiresInSec = 3600): Promise<string> {
    return this.links.url('get', key, expiresInSec);
  }
}

/**
 * Proxy mode: keeps another store (for example a self-hosted S3 store) private.
 * Browsers and CI get Dejaview's own signed links, and the API passes the
 * data to and from the store over the internal network.
 */
export class ProxyStorage implements LinkedStorage {
  readonly links: SignedLinks;
  constructor(readonly inner: Storage, publicUrl: string, secret: string) {
    this.links = new SignedLinks(publicUrl, secret);
  }

  exists(key: string): Promise<boolean> { return this.inner.exists(key); }
  size(key: string): Promise<number | null> { return this.inner.size(key); }
  get(key: string): Promise<Buffer> { return this.inner.get(key); }
  put(key: string, body: Uint8Array, contentType: string): Promise<void> { return this.inner.put(key, body, contentType); }
  delete(key: string): Promise<void> { return this.inner.delete(key); }
  list(prefix: string): Promise<string[]> { return this.inner.list(prefix); }

  async presignPut(key: string, _contentType: string, expiresInSec = 900): Promise<string> {
    return this.links.url('put', key, expiresInSec);
  }

  async presignGet(key: string, expiresInSec = 3600): Promise<string> {
    return this.links.url('get', key, expiresInSec);
  }
}
