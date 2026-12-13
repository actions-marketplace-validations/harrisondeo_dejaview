#!/usr/bin/env -S npx tsx
import { Command } from 'commander';
import { parseShard } from '@dejaview/core';
import { capture, parseViewports } from './capture.ts';
import { compareLocal } from './compare-local.ts';
import { gitInfo } from './git.ts';
import { outcomeFor, upload } from './upload.ts';

const program = new Command();
program.name('dejaview').description('Dejaview: visual regression tests for Storybook');
program.showHelpAfterError();

const collect = (value: string, previous: string[] = []) => [...previous, value];

program
  .command('capture')
  .description('Screenshot every story of a Storybook build folder or URL')
  .requiredOption('-s, --storybook <dirOrUrl>', 'Storybook build folder (storybook-static) or URL')
  .option('-o, --out <dir>', 'output folder', '.dejaview/capture')
  .option('--viewports <list>', 'comma-separated WIDTHxHEIGHT list', '1280x800')
  .option('-c, --concurrency <n>', 'pages in parallel', '8')
  .option('--shard <i/n>', 'only capture shard i of n, e.g. 1/4')
  .option('--include <glob>', 'story id glob to include (repeatable)', collect)
  .option('--exclude <glob>', 'story id glob to exclude (repeatable)', collect)
  .option('--verify', 'capture twice and flag stories that differ', false)
  .option('--timeout <ms>', 'per-story timeout', '30000')
  .option('--crop-padding <px>', 'space kept around cropped component stories', '8')
  .option('--no-a11y', 'skip the accessibility check')
  .option('--no-errors', 'skip the story error check (uncaught errors, console errors, failed requests)')
  .action(async (opts) => {
    const { failures } = await capture({
      storybook: opts.storybook,
      outDir: opts.out,
      viewports: parseViewports(opts.viewports),
      concurrency: Number(opts.concurrency),
      shard: opts.shard ? parseShard(opts.shard) : undefined,
      include: opts.include,
      exclude: opts.exclude,
      verify: opts.verify,
      timeoutMs: Number(opts.timeout),
      cropPadding: Number(opts.cropPadding),
      a11y: opts.a11y,
      errors: opts.errors,
      log: console.log,
    });
    if (failures.length) process.exitCode = 1;
  });

program
  .command('compare-local')
  .description('Compare two capture folders and write an HTML review report')
  .requiredOption('--base <dir>', 'baseline capture folder')
  .requiredOption('--head <dir>', 'new capture folder')
  .option('-o, --out <dir>', 'report folder', '.dejaview/report')
  .option('--threshold <n>', 'colour threshold 0..1', '0.1')
  .option('--min-changed-percent <n>', 'ignore changes below this percent of pixels', '0')
  .option('--fail-on-changes', 'exit with code 1 if anything changed', false)
  .action(async (opts) => {
    const summary = await compareLocal({
      baseDir: opts.base,
      headDir: opts.head,
      outDir: opts.out,
      threshold: Number(opts.threshold),
      minChangedPercent: Number(opts.minChangedPercent),
      log: console.log,
    });
    console.log(`Report: ${opts.out}/index.html`);
    if (opts.failOnChanges && summary.changed + summary.new + summary.removed > 0) process.exitCode = 1;
  });

program
  .command('upload')
  .description('Upload a capture folder to the Dejaview server')
  .option('-d, --dir <dir>', 'capture folder', '.dejaview/capture')
  .option('--api-url <url>', 'server URL (or DEJAVIEW_API_URL)', process.env.DEJAVIEW_API_URL ?? process.env.SNAPWISE_API_URL)
  .option('--token <token>', 'project CI token (or DEJAVIEW_TOKEN)', process.env.DEJAVIEW_TOKEN ?? process.env.SNAPWISE_TOKEN)
  .option('--commit <sha>', 'commit SHA (default: git HEAD)')
  .option('--branch <name>', 'branch name (default: current git branch)')
  .option('--pr <number>', 'pull request number')
  .option('--base-branch <name>', 'base branch for finding the merge-base', 'main')
  .option('--ancestors <list>', 'comma-separated ancestor SHAs, nearest first (default: from git)')
  .option('--build-key <key>', 'same value for every shard of one CI run (default: commit SHA + time)')
  .option('--shard <i/n>', 'which shard this upload is, e.g. 1/4', '1/1')
  .option('--storybook-url <url>', 'where this Storybook build is deployed, for links')
  .option('--storybook-dir <dir>', 'also upload this built Storybook folder, so Dejaview hosts this exact version for the build')
  .option('--wait', 'wait for the result and print it', false)
  .option('--fail-on-changes', 'wait, then fail (exit code 1) when changes need review or were rejected', false)
  .action(async (opts) => {
    if (!opts.apiUrl) throw new Error('Set --api-url or DEJAVIEW_API_URL');
    if (!opts.token) throw new Error('Set --token or DEJAVIEW_TOKEN');
    const needsGit = !opts.commit || !opts.branch || opts.ancestors === undefined;
    let fromGit: ReturnType<typeof gitInfo> | null = null;
    if (needsGit) {
      try {
        fromGit = gitInfo({ baseBranch: opts.baseBranch });
      } catch {
        throw new Error('Not in a git repository: pass --commit, --branch and --ancestors');
      }
      if (fromGit.warning && opts.ancestors === undefined) console.warn(`Warning: ${fromGit.warning}`);
    }
    const commitSha = opts.commit ?? fromGit!.commitSha;
    const result = await upload({
      dir: opts.dir,
      apiUrl: opts.apiUrl,
      token: opts.token,
      commitSha,
      branch: opts.branch ?? fromGit!.branch,
      prNumber: opts.pr ? Number(opts.pr) : undefined,
      ancestors: opts.ancestors !== undefined ? String(opts.ancestors).split(',').filter(Boolean) : fromGit!.ancestors,
      buildKey: opts.buildKey ?? `${commitSha}-${Date.now()}`,
      shard: parseShard(opts.shard),
      storybookUrl: opts.storybookUrl,
      storybookDir: opts.storybookDir,
      wait: opts.wait || opts.failOnChanges,
      log: console.log,
    });
    if (opts.failOnChanges) {
      const outcome = outcomeFor(result);
      // In GitHub Actions, these lines become an annotation on the pull request.
      const inActions = process.env.GITHUB_ACTIONS === 'true';
      if (outcome.warning) console.log(inActions ? `::warning title=Dejaview warnings::${outcome.warning}` : `Warning: ${outcome.warning}`);
      if (outcome.ok) {
        console.log(inActions ? `::notice title=Dejaview::${outcome.message}` : outcome.message);
      } else {
        console.log(inActions ? `::error title=Dejaview::${outcome.message}` : `Error: ${outcome.message}`);
        process.exitCode = 1;
      }
    } else if (result.status === 'failed') {
      process.exitCode = 1;
    }
  });

try {
  await program.parseAsync();
} catch (err) {
  // Show a short message, not a stack trace, for problems the user can fix.
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
