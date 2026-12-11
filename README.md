# Snapwise

Self-hosted visual regression testing for Storybook: a Chromatic replacement we own.

Done so far:

- **Phase 1:** capture screenshots from any Storybook and compare two captures
  locally, with an HTML review report.
- **Phase 2:** the server: Postgres schema, S3 (or local folder) storage, upload
  dedupe, baseline selection per commit, diff worker, approvals carried forward.

- **Phase 3:** the review app: GitHub sign-in, repo-based permissions, build
  lists, and a review screen with approve, reject, undo, folder and bulk approve.

Next: the GitHub App and Action (phase 4).

## Layout

| Path | What it is |
| --- | --- |
| `packages/core` | Story listing, sharding, hashing, image diff and changed-region detection. Shared by the CLI and (later) the server. |
| `packages/cli` | The `snapwise` command: `capture`, `compare-local` and `upload`, plus the HTML report. |
| `packages/server` | API, database schema and migrations, storage, diff worker. |
| `packages/web` | The review app (React + Vite), served by the server. |
| `packages/theme` | Shared design tokens (light and dark), base components and icons. |
| `examples/storybook` | A small React + Vite Storybook for trying changes. |
| `scripts/demo.sh` | Builds the example twice, captures both and writes a report. |

## Quick start

```bash
npm install
npm test            # unit tests + end-to-end capture test with real Chromium
npm run demo        # then open .snapwise/demo/report/index.html
```

`npm run demo` builds the example Storybook as variant `a` (baseline) and
variant `b` (with deliberate changes), captures both at 375x667 and 1280x800,
and compares them. Variant `b` changes the primary button colour and card
padding, adds a Badge story (new) and drops the LegacyBanner story (removed).

To try your own change, edit a component in `examples/storybook/src` and run:

```bash
(cd examples/storybook && npx storybook build -o storybook-static-mine --quiet)
npm run snapwise -- capture -s examples/storybook/storybook-static-mine -o .snapwise/mine --viewports 375x667,1280x800
npm run snapwise -- compare-local --base .snapwise/demo/base --head .snapwise/mine -o .snapwise/mine-report
```

`npm run storybook` starts the example in dev mode on port 6006.

## CLI

```bash
snapwise capture -s <storybook-static folder or URL> -o <out dir> \
  [--viewports 375x667,1280x800] [--concurrency 8] [--shard 1/4] \
  [--include 'button--*'] [--exclude 'legacy-*'] [--verify] [--timeout 30000]

snapwise compare-local --base <capture dir> --head <capture dir> -o <report dir> \
  [--threshold 0.1] [--min-changed-percent 0] [--fail-on-changes]
```

- Stories tagged `no-snapshot` are skipped.
- `--verify` captures each story twice and flags stories that render differently (flaky).
- Captures run with a fixed clock, UTC time zone, reduced motion and animations off.

## Server

Needs Postgres 16 and either S3 or a local folder for images.

```bash
cd packages/server
export DATABASE_URL=postgres://snapwise:snapwise@127.0.0.1:5432/snapwise_dev
# S3 (production):  STORAGE=s3 S3_BUCKET=... AWS_REGION=...   (AWS credentials from the usual chain)
# Local folder:     STORAGE=fs FS_STORAGE_DIR=../../.snapwise/storage SIGNING_SECRET=change-me
npx tsx src/main.ts migrate
npx tsx src/main.ts create-project web acme/web main   # prints the CI token once
npx tsx src/main.ts api       # HTTP API on PORT (default 3000)
npx tsx src/main.ts worker    # diff worker (pg-boss queue in Postgres)
npx tsx src/main.ts dev       # API + worker in one process, for development
```

Review app settings:

```bash
SESSION_SECRET=...            # long random string; encrypts stored GitHub tokens
AUTH=github                   # or AUTH=dev for local use: signs you in without GitHub
GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=...   # the GitHub App's OAuth credentials
PUBLIC_URL=https://snapwise.example.com         # GitHub callback: $PUBLIC_URL/auth/callback
```

Build the review app once (`npm run web:build`); the server then serves it at
`/`. For UI work, run the server with `dev` on port 3000 and `npm run web:dev`
(Vite on port 5173, proxying `/api` and `/auth` to the server).

Who can do what comes from the GitHub repository linked to the project: write
access can approve and reject, read access can view, no access sees nothing.

Upload a capture from CI or locally:

```bash
export SNAPWISE_API_URL=http://localhost:3000 SNAPWISE_TOKEN=sw_...
npm run snapwise -- upload -d .snapwise/capture --pr 12 --wait
# outside git, pass --commit, --branch and --ancestors yourself
```

How a build is processed:

1. Each shard uploads only images the server has never stored (content hash),
   using presigned URLs, then sends its snapshot list.
2. When every shard is in, the server picks the base build: the newest
   accepted (`passed` or `approved`) build on the nearest ancestor commit.
3. Snapshots with the same hash as the base are unchanged and cost nothing.
   The worker compares the rest, stores a diff image and a red mask, and boxes
   the changed regions.
4. Status: `passed` (no changes), `changes` (waiting for review), `approved`,
   `rejected`, or `failed`. The first build on the default branch becomes the
   baseline automatically. Removed stories need no review.
5. An approval carries forward to later pushes on the same PR with the same
   pixels, and to the default branch after merge.

Server tests use `postgres://snapwise:snapwise@127.0.0.1:5432/snapwise_test` (override with
`TEST_DATABASE_URL`) and are skipped if it is not reachable.

## Review app

- **Projects:** each project with its latest build.
- **Builds:** newest first, with status, branch, PR, commit and a result summary.
- **Review:** changes grouped by Storybook folder, filtered by To review,
  Approved, Rejected or All, with search. Each story shows side by side,
  slider or highlight views. Approve (`A`), reject (`R`) and undo (`U`) one
  story; approve a whole folder or every pending change with a confirm step.
  After a decision the next story opens. People with read access see the same
  screens without the review buttons.

## Report

The report lists changed, new and removed stories grouped by Storybook folder.
Each story has three views (keys `1`, `2`, `3`; `J`/`K` for next and previous):

- **Side by side:** baseline and new.
- **Slider:** drag to wipe between baseline and new.
- **Highlight:** the new screenshot with changed pixels in red, an opacity
  slider, and outlines around each changed region (click one to zoom in).

## Notes

- Playwright is pinned to `1.63.0`. In CI, use the matching
  `mcr.microsoft.com/playwright:v1.63.0` image so screenshots match between runs.
- Image diffing uses pixelmatch for now (pure JavaScript, no binary download).
  The plan's odiff can replace it in the server's diff worker if speed needs it.
