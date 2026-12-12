import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { eq, sql } from 'drizzle-orm';
import { upload } from '../../cli/src/upload.ts';
import { createApp } from '../src/app.ts';
import { createProject } from '../src/auth.ts';
import { processBuildDiffs, type Services } from '../src/builds.ts';
import { connect, runMigrations, type Database } from '../src/db/client.ts';
import { project } from '../src/db/schema.ts';
import { GITHUB_ISSUER, GitHubOidcVerifier, signCiToken, verifyCiToken } from '../src/oidc.ts';
import { InlineQueue } from '../src/queue.ts';
import { FsStorage } from '../src/storage.ts';
import { BLUE, DB_URL, dbReachable, makeCapture, resetDatabase } from './helpers.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const AUD = 'https://dejaview.example.com';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

/** A GitHub Actions ID token, signed like GitHub signs them. */
function idToken(claims: Record<string, unknown> = {}, opts: { kid?: string; key?: typeof privateKey } = {}): string {
  const t = now();
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: opts.kid ?? 'k1' });
  const body = b64({
    iss: GITHUB_ISSUER, aud: AUD, sub: 'repo:acme/web:ref:refs/heads/main', iat: t - 5, nbf: t - 5, exp: t + 300,
    repository: 'acme/web', repository_id: '1234', ...claims,
  });
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(opts.key ?? privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

function fakeJwks(calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    calls.push(String(input));
    return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] });
  }) as typeof fetch;
}

const verifier = (calls?: string[]) => new GitHubOidcVerifier({ audience: AUD, fetchFn: fakeJwks(calls) });

describe('GitHub ID tokens', () => {
  it('accepts a valid token and caches the keys', async () => {
    const calls: string[] = [];
    const v = verifier(calls);
    expect(await v.verify(idToken())).toMatchObject({ repository: 'acme/web', repository_id: '1234' });
    await v.verify(idToken({ aud: `${AUD}/` }));
    expect(calls).toEqual([`${GITHUB_ISSUER}/.well-known/jwks`]);
  });

  it('refuses a token for another server, with a clear message', async () => {
    await expect(verifier().verify(idToken({ aud: 'https://other.example.com' }))).rejects.toThrow(/is for "https:\/\/other.example.com".*PUBLIC_URL/);
  });

  it('refuses expired, future, wrong-issuer and badly signed tokens', async () => {
    const v = verifier();
    await expect(v.verify(idToken({ exp: now() - 120 }))).rejects.toThrow(/expired/);
    await expect(v.verify(idToken({ nbf: now() + 600 }))).rejects.toThrow(/not valid yet/);
    await expect(v.verify(idToken({ iss: 'https://evil.example.com' }))).rejects.toThrow(/not from GitHub Actions/);
    await expect(v.verify(idToken({}, { key: other.privateKey }))).rejects.toThrow(/bad signature/);
    await expect(v.verify(idToken({}, { kid: 'nope' }))).rejects.toThrow(/unknown key/);
    await expect(v.verify('not-a-jwt')).rejects.toThrow(/not a valid JWT/);
  });
});

describe('upload tokens', () => {
  it('round-trips, and refuses tampered, expired or foreign tokens', () => {
    const t = signCiToken('secret', { p: 'proj', exp: now() + 60, sub: 's' });
    expect(t.startsWith('swt_')).toBe(true);
    expect(verifyCiToken('secret', t)).toMatchObject({ p: 'proj' });
    expect(verifyCiToken('other', t)).toBeNull();
    const [data, sig] = t.slice(4).split('.');
    const forged = `swt_${b64({ ...JSON.parse(Buffer.from(data, 'base64url').toString()), p: 'other' })}.${sig}`;
    expect(verifyCiToken('secret', forged)).toBeNull();
    expect(verifyCiToken('secret', signCiToken('secret', { p: 'proj', exp: now() - 1, sub: 's' }))).toBeNull();
    expect(verifyCiToken('secret', 'swt_garbage')).toBeNull();
  });
});

const enabled = await dbReachable();

describe.skipIf(!enabled)('token-free uploads from GitHub Actions', () => {
  let work: string;
  let database: Database;
  let svc: Services;
  let server: ServerType;
  let base: string;
  let projectId: string;

  const exchange = (token: string) => fetch(`${base}/api/ci/oidc`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
  });

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'sw-oidc-'));
    await resetDatabase();
    await runMigrations(DB_URL);
    database = connect(DB_URL);
    let handler: (req: Request) => Response | Promise<Response> = () => new Response('starting', { status: 503 });
    server = serve({ fetch: (req) => handler(req), port: 0 });
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    svc = { db: database.db, storage: new FsStorage(join(work, 'storage'), base, 'secret'), queue: { enqueueDiff: async () => undefined } };
    const queue = new InlineQueue((id) => processBuildDiffs(svc, id));
    svc.queue = queue;
    handler = createApp(svc, { oidc: { verifier: verifier(), secret: 'ci-secret', publicUrl: AUD } }).fetch;
  });

  beforeEach(async () => {
    await svc.db.execute(sql`truncate project, image, session restart identity cascade`);
    projectId = (await createProject(svc.db, { name: 'web', repo: 'Acme/Web' })).project.id;
  });

  afterAll(async () => {
    server?.close();
    await database?.close();
    await rm(work, { recursive: true, force: true });
  });

  it('trades an ID token for an upload token that works with the CLI', async () => {
    const res = await exchange(idToken());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; project: { id: string } };
    expect(body.project.id).toBe(projectId);
    const dir = await makeCapture(join(work, 'cap'), { 'button--primary': BLUE });
    const result = await upload({ dir, apiUrl: base, token: body.token, commitSha: 'a000001', branch: 'main', ancestors: [], buildKey: 'k1' });
    expect(result.number).toBe(1);
    // The first token links the repository's GitHub id to the project.
    const [row] = await svc.db.select().from(project).where(eq(project.id, projectId));
    expect(row.githubRepoId).toBe(1234);
  });

  it('refuses a repository with the same name but another GitHub id', async () => {
    await svc.db.update(project).set({ githubRepoId: 1234 }).where(eq(project.id, projectId));
    const res = await exchange(idToken({ repository_id: '9999' }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/not the repository this project was made for/);
  });

  it('says where to add a repository with no project', async () => {
    const res = await exchange(idToken({ repository: 'acme/other' }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(`No Dejaview project is linked to acme/other. Add it at ${AUD}/projects/new`);
  });

  it('refuses bad ID tokens and upload tokens signed with another secret', async () => {
    expect((await exchange(idToken({ aud: 'https://other.example.com' }))).status).toBe(401);
    const forged = signCiToken('wrong-secret', { p: projectId, exp: now() + 60, sub: 's' });
    const res = await fetch(`${base}/api/ci/builds/00000000-0000-0000-0000-000000000000`, { headers: { authorization: `Bearer ${forged}` } });
    expect(res.status).toBe(401);
  });
});
