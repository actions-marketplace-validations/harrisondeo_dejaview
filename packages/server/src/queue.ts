import { PgBoss, type ConstructorOptions } from 'pg-boss';
import { parse } from 'pg-connection-string';
import type { PasswordFn } from './db/iam.ts';
import type { Queue } from './builds.ts';

const DIFF_QUEUE = 'diff-build';

/** The production queue: jobs live in Postgres, so no Redis is needed. */
export class PgBossQueue implements Queue {
  private readonly boss: PgBoss;
  constructor(databaseUrl: string, password?: PasswordFn) {
    // pg lets a password in the URL win over the password option, so with IAM
    // pass the URL's parts instead of the URL.
    const options = password
      ? { ...parse(databaseUrl), password } as ConstructorOptions
      : { connectionString: databaseUrl };
    this.boss = new PgBoss(options);
    this.boss.on('error', (err) => console.error('[queue]', err));
  }

  async start(): Promise<void> {
    await this.boss.start();
    await this.boss.createQueue(DIFF_QUEUE).catch(() => undefined);
  }

  async enqueueDiff(buildId: string): Promise<void> {
    await this.boss.send(DIFF_QUEUE, { buildId }, { retryLimit: 2, retryDelay: 10, singletonKey: buildId });
  }

  async work(handler: (buildId: string) => Promise<void>): Promise<void> {
    await this.boss.work<{ buildId: string }>(DIFF_QUEUE, async (jobs) => {
      for (const job of jobs) await handler(job.data.buildId);
    });
  }

  stop(): Promise<void> {
    return this.boss.stop({ graceful: true });
  }
}

/** Runs jobs in this process. For tests and single-process development. */
export class InlineQueue implements Queue {
  private running = new Set<Promise<void>>();
  constructor(private readonly handler: (buildId: string) => Promise<void>) {}

  async enqueueDiff(buildId: string): Promise<void> {
    const p = this.handler(buildId)
      .catch((err) => console.error('[inline-queue]', err))
      .finally(() => this.running.delete(p));
    this.running.add(p);
  }

  /** Wait until every queued job has finished. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }
}
