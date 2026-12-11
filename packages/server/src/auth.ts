import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from './db/client.ts';
import { project, type Project } from './db/schema.ts';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface NewProject {
  name: string;
  repo?: string;
  defaultBranch?: string;
}

/** Create a project and return its CI token. The token is shown once; only its hash is stored. */
export async function createProject(db: Db, input: NewProject): Promise<{ project: Project; token: string }> {
  const token = `sw_${randomBytes(24).toString('base64url')}`;
  const [row] = await db.insert(project).values({
    name: input.name,
    repo: input.repo ?? null,
    defaultBranch: input.defaultBranch ?? 'main',
    tokenHash: hashToken(token),
  }).returning();
  return { project: row, token };
}

export async function projectForToken(db: Db, token: string): Promise<Project | null> {
  const [row] = await db.select().from(project).where(eq(project.tokenHash, hashToken(token)));
  return row ?? null;
}
