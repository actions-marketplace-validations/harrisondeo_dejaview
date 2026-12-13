import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { connect, runMigrations } from '../src/db/client.ts';
import { iamPassword } from '../src/db/iam.ts';
import { loadConfig } from '../src/config.ts';
import { PgBossQueue } from '../src/queue.ts';
import { DB_URL, dbReachable } from './helpers.ts';

const RDS = 'postgres://dejaview@db.abc123.eu-west-2.rds.amazonaws.com:5432/dejaview'
  + '?sslmode=verify-full&sslrootcert=/app/certs/aws-rds-global-bundle.pem';

describe('DATABASE_IAM_AUTH', () => {
  const saved = { ...process.env };
  beforeAll(() => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLEEXAMPLE00';
    process.env.AWS_SECRET_ACCESS_KEY = 'example-secret-example-secret-example00';
  });
  afterAll(() => { process.env = saved; });

  it('makes a new RDS login token for each connection', async () => {
    const token = await iamPassword(RDS, 'eu-west-2')();
    expect(token).toMatch(/^db\.abc123\.eu-west-2\.rds\.amazonaws\.com:5432\/\?Action=connect&DBUser=dejaview&/);
    expect(token).toContain('X-Amz-Signature=');
  });

  it('is off unless turned on', () => {
    const base = { AUTH: 'dev', STORAGE: 'fs', SESSION_SECRET: 'x'.repeat(32), DATABASE_URL: DB_URL };
    expect(loadConfig(base).databasePassword).toBeUndefined();
    expect(loadConfig({ ...base, DATABASE_URL: RDS, DATABASE_IAM_AUTH: 'true', AWS_REGION: 'eu-west-2' }).databasePassword).toBeTypeOf('function');
  });

  it('refuses settings that would skip the certificate check or mix in a password', () => {
    expect(() => iamPassword(RDS.replace('dejaview@', 'dejaview:pw@'), 'eu-west-2')).toThrow(/Remove the password/);
    expect(() => iamPassword(RDS.replace('verify-full', 'require'), 'eu-west-2')).toThrow(/sslmode=verify-full/);
    expect(() => iamPassword(RDS.replace(/&sslrootcert=.*/, ''), 'eu-west-2')).toThrow(/sslrootcert/);
    expect(() => iamPassword(RDS, undefined)).toThrow(/AWS_REGION/);
  });
});

describe.skipIf(!(await dbReachable()))('password from a function', () => {
  // The URL has no password: it must come from the function, as with IAM.
  const url = new URL(DB_URL);
  const pass = decodeURIComponent(url.password);
  url.password = '';
  let calls = 0;
  const password = async () => { calls++; return pass; };

  it('is used by the database client, migrations and the job queue', async () => {
    await runMigrations(url.toString(), password);
    const { db, close } = connect(url.toString(), 2, password);
    await db.execute(sql`select 1`);
    await close();
    const queue = new PgBossQueue(url.toString(), password);
    const before = calls;
    await queue.start();
    await queue.stop();
    expect(calls).toBeGreaterThan(before);
    expect(calls).toBeGreaterThanOrEqual(3);
  });
});
