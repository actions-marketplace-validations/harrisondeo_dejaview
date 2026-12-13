import { fileURLToPath } from 'node:url';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import * as schema from './schema.ts';
import type { PasswordFn } from './iam.ts';

export type Db = PostgresJsDatabase<typeof schema>;

export interface Database {
  db: Db;
  close(): Promise<void>;
}

export function connect(url: string, max = 10, password?: PasswordFn): Database {
  const client = postgres(url, { max, onnotice: () => undefined, ...(password && { pass: password }) });
  return { db: drizzle(client, { schema }), close: () => client.end() };
}

export async function runMigrations(url: string, password?: PasswordFn): Promise<void> {
  const client = postgres(url, { max: 1, onnotice: () => undefined, ...(password && { pass: password }) });
  try {
    await migrate(drizzle(client), { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
  } finally {
    await client.end();
  }
}
