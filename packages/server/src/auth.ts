import { createHash, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Db } from './db/client.ts';
import { project, type Project } from './db/schema.ts';
import { HttpError } from './errors.ts';
import type { GitHubClaims } from './oidc.ts';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface NewProject {
  name: string;
  repo?: string;
  defaultBranch?: string;
  githubRepoId?: number | null;
}

/** A new upload token. Only its hash is stored. */
export const newToken = () => `sw_${randomBytes(24).toString('base64url')}`;

/** Create a project and return its CI token. The token is shown once; only its hash is stored. */
export async function createProject(db: Db, input: NewProject): Promise<{ project: Project; token: string }> {
  const token = newToken();
  const [row] = await db.insert(project).values({
    name: input.name,
    repo: input.repo ?? null,
    defaultBranch: input.defaultBranch ?? 'main',
    githubRepoId: input.githubRepoId ?? null,
    tokenHash: hashToken(token),
  }).returning();
  return { project: row, token };
}

export async function projectForToken(db: Db, token: string): Promise<Project | null> {
  const [row] = await db.select().from(project).where(eq(project.tokenHash, hashToken(token)));
  return row ?? null;
}

/** Projects whose repository is "owner/name", ignoring case as GitHub does. */
export function projectsForRepo(db: Db, repo: string): Promise<Project[]> {
  return db.select().from(project).where(sql`lower(${project.repo}) = lower(${repo})`);
}

/**
 * The project a GitHub Actions ID token may upload to: the one linked to the
 * token's repository. The repository's id must match too, so a deleted
 * repository's name, reused by someone else, gets no access. Projects made
 * before the id was stored take it from their first token.
 */
export async function projectForGitHubClaims(db: Db, claims: GitHubClaims, addProjectUrl: string): Promise<Project> {
  const found = await projectsForRepo(db, claims.repository);
  if (!found.length) {
    throw new HttpError(403, `No Snapwise project is linked to ${claims.repository}. Add it at ${addProjectUrl}`);
  }
  if (found.length > 1) {
    throw new HttpError(409, `${found.length} Snapwise projects are linked to ${claims.repository}. Use a project token, or link only one project to it.`);
  }
  const proj = found[0];
  const repoId = Number(claims.repository_id);
  if (!Number.isSafeInteger(repoId)) throw new HttpError(401, 'The GitHub ID token has no repository id');
  if (proj.githubRepoId == null) {
    const [row] = await db.update(project).set({ githubRepoId: repoId }).where(eq(project.id, proj.id)).returning();
    return row;
  }
  if (proj.githubRepoId !== repoId) {
    throw new HttpError(403, `${claims.repository} is not the repository this project was made for (its GitHub id changed). `
      + 'If the repository was deleted and made again, remove the project and add it again.');
  }
  return proj;
}
