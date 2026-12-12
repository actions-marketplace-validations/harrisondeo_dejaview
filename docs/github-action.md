# The Snapwise GitHub Action

The action takes screenshots of your built Storybook and sends them to your
Snapwise server. On a pull request, the step fails while visual changes wait
for review, like Chromatic. Approve the changes in Snapwise, click
**Re-run jobs**, and the step passes.

Back to the [README](../README.md).

## Before you start

1. A running Snapwise server that GitHub Actions can reach. See
   [Deploy Snapwise](self-hosting.md).
2. A project for the repository, and its project token:
   `snapwise-server create-project <name> <owner/repo> main`.
3. In the repository, under **Settings → Secrets and variables → Actions**:
   - the secret `SNAPWISE_TOKEN`: the project token;
   - the variable `SNAPWISE_API_URL`: the server's address, for example
     `https://snapwise.example.com`.
4. Access to the private parts. While the Snapwise repository and images are
   private:
   - **The action:** in the Snapwise repository, open
     **Settings → Actions → General → Access** and choose
     **Accessible from repositories owned by the user** (or by the
     organization).
   - **The CLI image:** open the `snapwise-cli` package on GitHub, then
     **Package settings → Manage Actions access**, and add the repository
     with the **Read** role.

## Workflow

Save this as `.github/workflows/snapwise.yml`. Change the Node.js and build
steps to match your project.

```yaml
name: Snapwise

on:
  pull_request:
  push:
    branches: [main]     # keeps the baseline up to date
  workflow_dispatch:     # "Run workflow" button, for example for the first baseline

permissions:
  contents: read
  packages: read         # to pull the CLI image from ghcr.io

concurrency:
  group: snapwise-${{ github.ref }}
  cancel-in-progress: true

jobs:
  visual-tests:
    name: Visual tests
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # Snapwise reads the history to find the baseline
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run build-storybook
      - uses: harrisondeo/snapwise@main
        with:
          api-url: ${{ vars.SNAPWISE_API_URL }}
          token: ${{ secrets.SNAPWISE_TOKEN }}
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

Each run and each re-run makes its own build. The step also writes a short
summary with a link to the review on the run's page. With the GitHub App set
up on the server, the pull request also gets a
[comment that lists the changed stories](../README.md#the-pull-request-comment).

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `api-url` | — (required) | Address of your Snapwise server |
| `token` | — (required) | The project token. Keep it in a secret |
| `storybook-dir` | `storybook-static` | Folder with the built Storybook, relative to `working-directory` |
| `working-directory` | `.` | Folder to run in. For a Storybook in a subfolder of a monorepo |
| `viewports` | `1280x800` | Screen sizes, comma-separated `WIDTHxHEIGHT` |
| `fail-on-changes` | `true` | On pull requests, fail while changes wait for review. `false` only reports them |
| `shard` | empty | This job's part of a big Storybook, for example `1/4`. See [Split a big Storybook](#split-a-big-storybook) |
| `capture-args` | empty | More options for `snapwise capture`, separated by spaces, without quotes. For example `--exclude *--loading --timeout 60000` |
| `base-branch` | the repository's default branch | The branch that holds the baseline |
| `cli-image` | `ghcr.io/harrisondeo/snapwise-cli:latest` | The CLI image. Pin a version with a `sha-…` tag |
| `registry-token` | `github.token` | Token to pull the CLI image from ghcr.io |

## Outputs

| Output | What it is |
| --- | --- |
| `review-url` | Link to the build in the review app |
| `status` | The build's status: `passed`, `changes`, `approved`, `rejected` or `failed` |

Give the step an `id` to use them, for example
`${{ steps.snapwise.outputs.review-url }}`.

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
      - uses: harrisondeo/snapwise@main
        with:
          api-url: ${{ vars.SNAPWISE_API_URL }}
          token: ${{ secrets.SNAPWISE_TOKEN }}
          shard: ${{ matrix.shard }}/4
```

## Troubleshooting

| Problem | What to do |
| --- | --- |
| `No built Storybook in …` | Build Storybook in an earlier step, or set `storybook-dir` and `working-directory` |
| `Could not sign in to ghcr.io` or `denied` when pulling the image | Add `packages: read` to the workflow's `permissions`, and give the repository access to the `snapwise-cli` package (see [Before you start](#before-you-start)) |
| `Unable to resolve action harrisondeo/snapwise` | The Snapwise repository is private. Allow access in its **Settings → Actions → General → Access** |
| Every story is "new" on a pull request | There is no accepted build on the main branch yet. Run the workflow on `main` first (**Actions → Snapwise → Run workflow**) |
| `Could not reach …` | GitHub Actions cannot reach your server. See [Troubleshooting](../README.md#troubleshooting) |
