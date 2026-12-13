import { createHash } from 'node:crypto';
import { serve } from '@hono/node-server';
import { createApp, type AppOptions } from './app.ts';
import { createProject } from './auth.ts';
import { processBuildDiffs, type Services } from './builds.ts';
import { cleanup, scheduleCleanup } from './cleanup.ts';
import { fillMissingSizesLater } from './usage.ts';
import { loadConfig, type Config } from './config.ts';
import { connect, runMigrations, type Db } from './db/client.ts';
import { GitHubChecks } from './github-checks.ts';
import { project } from './db/schema.ts';
import { GitHubOidcVerifier } from './oidc.ts';
import { InlineQueue, PgBossQueue } from './queue.ts';
import { S3Storage } from './storage.ts';

const usage = `Usage: dejaview-server <command>   (from the repository: npm run server -- <command>)
  migrate                                   run database migrations
  create-project <name> [repo] [branch]     create a project and show its project token
  list-projects                             list projects with their GitHub repository
  api                                       run the HTTP API
  worker                                    run the diff worker (also removes old builds every day)
  cleanup [--dry-run]                       remove builds older than RETENTION_DAYS and unused screenshots now
  dev                                       API and diff worker in one process (development)`;

/** The GitHub App, when it is configured: checks, comments and its install link. */
const githubApp = (db: Db, config: Config) =>
  config.githubApp ? new GitHubChecks(db, { ...config.githubApp, publicUrl: config.publicUrl, comments: config.prComments }) : null;

/** Post "Dejaview" checks on pull requests when the GitHub App is configured. */
function statusListener(checks: GitHubChecks | null): Services['onStatus'] {
  if (!checks) {
    console.log('Pull request checks are off: set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY to turn them on.');
    return undefined;
  }
  return (b, counts) => checks.sync(b, counts);
}

const appOptions = (config: Config, checks: GitHubChecks | null): AppOptions => ({
  review: {
    auth: config.auth, cipher: config.cipher, publicUrl: config.publicUrl,
    installUrl: checks ? () => checks.installUrl() : undefined,
    settingsAccess: config.settingsAccess,
    githubApp: checks ? { installedOn: (repo) => checks.installedOn(repo), comments: config.prComments } : undefined,
  },
  webDir: config.webDir,
  oidc: { verifier: new GitHubOidcVerifier({ audience: config.publicUrl }), secret: config.ciSecret, publicUrl: config.publicUrl },
  // Its own key, derived from SESSION_SECRET, so every API server signs the same Storybook links.
  storybookSecret: createHash('sha256').update(`dejaview-storybook:${config.ciSecret}`).digest('hex'),
});

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const commands = ['migrate', 'create-project', 'list-projects', 'cleanup', 'api', 'worker', 'dev'];
  if (!command || !commands.includes(command)) {
    console.log(usage);
    process.exitCode = command && !['help', '--help', '-h'].includes(command) ? 1 : 0;
    return;
  }
  const config = loadConfig();

  if (command === 'migrate') {
    await runMigrations(config.databaseUrl, config.databasePassword);
    console.log('Migrations applied');
    if (config.createBucket && config.bucketStorage instanceof S3Storage) {
      console.log(`S3 bucket ${await config.bucketStorage.ensureBucket()}`);
    }
    return;
  }

  const { db, close } = connect(config.databaseUrl, 10, config.databasePassword);

  if (command === 'list-projects') {
    const rows = await db.select().from(project).orderBy(project.name);
    if (!rows.length) console.log('No projects yet. Create one with: dejaview-server create-project <name> <owner/repo> <branch>');
    for (const p of rows) {
      console.log(`${p.name}  repo: ${p.repo ?? '(none: nobody can see it with GitHub sign-in)'}  branch: ${p.defaultBranch}`);
    }
    await close();
    return;
  }

  if (command === 'cleanup') {
    const dryRun = args.includes('--dry-run');
    if (config.retentionDays === 0) {
      console.log('RETENTION_DAYS is 0: nothing is removed.');
    } else {
      const r = await cleanup({ db, storage: config.storage }, { retentionDays: config.retentionDays, dryRun });
      console.log(`${dryRun ? 'Would remove' : 'Removed'} ${r.builds} builds older than ${config.retentionDays} days, `
        + `${r.images} unused screenshots, ${r.diffImages} diff images and ${r.storybookFiles} Storybook files.`);
    }
    await close();
    return;
  }

  if (command === 'create-project') {
    const [name, repo, branch] = args;
    if (!name) throw new Error(usage);
    const { project, token } = await createProject(db, { name, repo, defaultBranch: branch });
    console.log(`Project ${project.name} (${project.id})\nProject token (shown one time, copy it now): ${token}`);
    await close();
    return;
  }

  if (command === 'api' || command === 'worker') {
    const queue = new PgBossQueue(config.databaseUrl, config.databasePassword);
    await queue.start();
    const checks = githubApp(db, config);
    const svc: Services = { db, storage: config.storage, queue, onStatus: statusListener(checks) };
    if (command === 'worker') {
      await queue.work((buildId) => processBuildDiffs(svc, buildId));
      scheduleCleanup(svc, config.retentionDays);
      fillMissingSizesLater(svc);
      console.log('Diff worker running');
    } else {
      serve({ fetch: createApp(svc, appOptions(config, checks)).fetch, port: config.port });
      console.log(`API listening on ${config.publicUrl}`);
    }
    const shutdown = async () => { await queue.stop(); await close(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (command === 'dev') {
    await runMigrations(config.databaseUrl, config.databasePassword);
    const checks = githubApp(db, config);
    const svc: Services = { db, storage: config.storage, queue: { enqueueDiff: async () => undefined }, onStatus: statusListener(checks) };
    const queue = new InlineQueue((buildId) => processBuildDiffs(svc, buildId));
    svc.queue = queue;
    serve({ fetch: createApp(svc, appOptions(config, checks)).fetch, port: config.port });
    scheduleCleanup(svc, config.retentionDays);
    fillMissingSizesLater(svc);
    console.log(`Dev API + worker listening on ${config.publicUrl} (auth: ${config.auth.kind})`);
    return;
  }

  await close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
