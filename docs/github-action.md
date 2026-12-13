# The Dejaview GitHub Action

The action takes screenshots of your built Storybook and sends them to your
Dejaview server. On a pull request, the step fails while visual changes wait
for review, like Chromatic. Approve the changes in Dejaview, click
**Re-run jobs**, and the step passes.

Back to the [README](../README.md).

## Before you start

1. A running Dejaview server that GitHub Actions can reach. See
   [Deploy Dejaview](self-hosting.md).
2. A project for the repository: in Dejaview, click **Add a project**.
3. In the repository, under **Settings → Secrets and variables → Actions → Variables**,
   the variable `DEJAVIEW_API_URL`: the server's address, the same as its
   `PUBLIC_URL`, for example `https://dejaview.example.com`.

   No secret is needed. The workflow's `id-token: write` permission lets
   GitHub prove to Dejaview which repository the job runs in. Dejaview then
   gives the job an upload token for that repository's project, valid for 2 hours.
4. Access to the private parts. While the Dejaview repository and images are
   private:
   - **The action:** in the Dejaview repository, open
     **Settings → Actions → General → Access** and choose
     **Accessible from repositories owned by the user** (or by the
     organization).
   - **The CLI image:** open the `dejaview-cli` package on GitHub, then
     **Package settings → Manage Actions access**, and add the repository
     with the **Read** role.

## Workflow

Save this as `.github/workflows/dejaview.yml`. Change the Node.js and build
steps to match your project.

```yaml
name: Dejaview

on:
  pull_request:
  push:
    branches: [main]     # keeps the baseline up to date
  workflow_dispatch:     # "Run workflow" button, for example for the first baseline

permissions:
  contents: read
  packages: read         # to pull the CLI image from ghcr.io
  id-token: write        # to sign in to Dejaview without a stored token

concurrency:
  group: dejaview-${{ github.ref }}
  cancel-in-progress: true

jobs:
  visual-tests:
    name: Visual tests
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0   # Dejaview reads the history to find the baseline
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run build-storybook
      - uses: harrisondeo/dejaview@main
        with:
          api-url: ${{ vars.DEJAVIEW_API_URL }}
          viewports: 375x667,1280x800
```

To block merging until the changes are approved, make **Visual tests** a
required check. See
[Make the check block merging](../README.md#make-the-check-block-merging).

## What it does

| Event | What happens |
| --- | --- |
| Pull request | Compares with the newest accepted build on the main branch. Fails while changes wait for review or when a change was rejected. Approvals carry over to re-runs and new pushes |
| Push and other events | Uploads the build, waits for the result, and prints it. Does not fail on changes. A build on the main branch becomes the new baseline when it has no changes, or when all of its changes are approved |

New accessibility problems and story errors show as a warning on the run, or
fail it, depending on the project's [accessibility](../README.md#accessibility-checks)
and [story error](../README.md#story-errors) settings.

Each run and each re-run makes its own build. The step also writes a short
summary with a link to the review on the run's page. With the GitHub App set
up on the server, the pull request also gets a
[comment that lists the changed stories](../README.md#the-pull-request-comment).

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `api-url` | — (required) | Address of your Dejaview server |
| `token` | empty | Leave it empty to sign in with GitHub's ID token (needs `id-token: write`). Or a project token from `dejaview-server create-project`, kept in a secret |
| `storybook-dir` | `storybook-static` | Folder with the built Storybook, relative to `working-directory` |
| `working-directory` | `.` | Folder to run in. For a Storybook in a subfolder of a monorepo |
| `viewports` | `1280x800` | Screen sizes, comma-separated `WIDTHxHEIGHT` |
| `fail-on-changes` | `true` | On pull requests, fail while changes wait for review. `false` only reports them |
| `shard` | empty | This job's part of a big Storybook, for example `1/4`. See [Split a big Storybook](#split-a-big-storybook) |
| `host-storybook` | `false` | `true` also uploads the built Storybook, so each build has a link to its exact version. Only changed files are uploaded. See [Hosted Storybook](../README.md#hosted-storybook) |
| `capture-args` | empty | More options for `dejaview capture`, separated by spaces, without quotes. For example `--exclude *--loading --timeout 60000`. Add `--no-a11y` to skip the accessibility check, or `--no-errors` to skip the story error check |
| `base-branch` | the pull request's base branch, or else the repository's default branch | The branch that holds the baseline. A stacked pull request compares with the approved build of the pull request below it, or with the default branch when that is not approved yet |
| `cli-image` | `ghcr.io/harrisondeo/dejaview-cli:latest` | The CLI image. Pin a version with a `sha-…` tag |
| `registry-token` | `github.token` | Token to pull the CLI image from ghcr.io |

## Outputs

| Output | What it is |
| --- | --- |
| `review-url` | Link to the build in the review app |
| `status` | The build's status: `passed`, `changes`, `approved`, `rejected` or `failed` |
| `storybook-url` | Link to the build's hosted Storybook, with `host-storybook: true` |

Give the step an `id` to use them, for example
`${{ steps.dejaview.outputs.review-url }}`.

## Split a big Storybook

For thousands of stories, split the work over parallel jobs. Every job uses
the same build, and the build finishes when every part is in.

```yaml
jobs:
  visual-tests:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        shard: [1, 2, 3, 4]
    steps:
      # ... checkout, install and build Storybook as above ...
      - uses: harrisondeo/dejaview@main
        with:
          api-url: ${{ vars.DEJAVIEW_API_URL }}
          shard: ${{ matrix.shard }}/4
```

## Troubleshooting

| Problem | What to do |
| --- | --- |
| `Add 'id-token: write' to the workflow's permissions` | Add `id-token: write` under `permissions`. Pull requests from forks get no ID token: use a project token there, or skip them |
| `No Dejaview project is linked to owner/name` | Add the repository in Dejaview: **Add a project** |
| `The ID token is for "…", but this server is …` | Set `api-url` to the server's `PUBLIC_URL`, exactly |
| `… is not the repository this project was made for` | The repository was deleted and made again with the same name. Remove the project and add it again |
| `No built Storybook in …` | Build Storybook in an earlier step, or set `storybook-dir` and `working-directory` |
| `Could not sign in to ghcr.io` or `denied` when pulling the image | Add `packages: read` to the workflow's `permissions`, and give the repository access to the `dejaview-cli` package (see [Before you start](#before-you-start)) |
| `Unable to resolve action harrisondeo/dejaview` | The Dejaview repository is private. Allow access in its **Settings → Actions → General → Access** |
| Every story is "new" on a pull request | There is no accepted build on the main branch yet. Run the workflow on `main` first (**Actions → Dejaview → Run workflow**) |
| `Could not reach …` | GitHub Actions cannot reach your server. See [Troubleshooting](../README.md#troubleshooting) |
