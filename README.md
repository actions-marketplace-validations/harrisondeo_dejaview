# Dejaview

Dejaview finds visual changes in your Storybook. It takes a screenshot of every
story, compares each screenshot with the approved version, and shows you what
changed. You approve or reject each change in a web app. You run Dejaview
yourself, so there is no limit on the number of screenshots.

Dejaview was called Snapwise. To move a running server, see
[Moving from Snapwise](docs/self-hosting.md#moving-from-snapwise).

![The review app: the baseline and the new screenshot side by side, with the list of changes on the left](docs/images/review-side-by-side.png)

## What Dejaview does

- Takes screenshots of every story in Storybook 7 or newer. Storybook 6 also works
  if `features.buildStoriesJson` is on.
- Crops component stories to the component. Takes full-length screenshots of page stories.
- Compares each screenshot with the last approved one, pixel by pixel.
- Shows changes three ways: side by side, a slider, and a red highlight.
- Lets people with write access to the GitHub repository approve or reject each change.
- Remembers approvals: you approve a change one time, not again on every push.
- Checks every story for accessibility problems with axe-core, and shows the new
  ones as warnings or as changes to review. See [Accessibility checks](#accessibility-checks).
- Reports errors while each story loads (uncaught errors, console errors and
  failed requests) in the same way. See [Story errors](#story-errors).

## Status

This is a proof of concept.

| Part | Status |
| --- | --- |
| Screenshot tool (`dejaview` command) | Works |
| Local comparison report (no server) | Works |
| Server: stores builds, screenshots and approvals | Works |
| Review app: sign in, review and approve | Works |
| Sign in with GitHub | Built and unit tested, not yet tried with a real GitHub App |
| Pass or fail check on GitHub pull requests | Works. Needs the GitHub App's App ID and private key |
| Removes old builds and unused screenshots | Works. Once a day, keeps 30 days by default |
| GitHub Action for CI | Works. See [The Dejaview GitHub Action](docs/github-action.md) |
| Docker images and Compose files (works with Portainer) | Works. See [Build and publish the images](docs/publishing-images.md) and [Deploy Dejaview](docs/self-hosting.md) |
| Your own S3 store (SeaweedFS) instead of AWS | Works, in the Docker Compose setup |

## How it works

1. CI builds your Storybook.
2. `dejaview capture` opens each story in Chromium and saves a screenshot.
3. `dejaview upload` sends the screenshots to the Dejaview server. It sends
   only screenshots the server does not already have.
4. The server finds the last approved build on an earlier commit. This is the
   **baseline**. It compares each new screenshot with the baseline.
5. People open the build in the review app and approve or reject each change.
6. When all changes are approved, the build is **approved**. A build on
   `main` with no changes becomes the next baseline.

## Requirements

| You need | Version | Used for |
| --- | --- | --- |
| Node.js | 26.15.1 or newer (`.nvmrc` says 26) | Everything |
| npm | 10 or newer | Installing packages |
| Chromium for Playwright | Installed with `npm run setup:browser` | Taking screenshots |
| PostgreSQL | 16 | The server's database. Not needed for the local report |
| An S3 bucket | Any | Storing screenshots on a shared server. A local folder works for testing |
| A GitHub App | — | Sign-in for a shared server. Not needed for local testing |

Screenshots must always be taken on the same kind of machine. Different
operating systems draw fonts differently, and Dejaview sees that as a change.
In CI, use the `dejaview-cli` Docker image (or the [GitHub Action](docs/github-action.md), which uses it).

## Try it in 5 minutes (no server)

This builds the example Storybook two times, with and without some changes,
and compares them.

```bash
npm install
npm run setup:browser
npm run demo
```

Then open `.dejaview/demo/report/index.html` in your browser.

You see 22 changed, 2 new and 2 removed screenshots. The changes are a new
button colour and more padding in cards. The pages under **Pages** show how
these changes look in full page layouts.

## Run the server on your computer

Use this to try the review app. It uses a local folder for screenshots and
lets you sign in without GitHub.

1. Install PostgreSQL 18 and create a user and a database:

   ```bash
   sudo -u postgres psql -c "CREATE USER dejaview WITH PASSWORD 'dejaview' CREATEDB;"
   sudo -u postgres createdb -O dejaview dejaview_dev
   ```

2. Copy the example settings. They work as they are:

   ```bash
   cp .env.example .env
   ```

3. Build the review app and set up the database:

   ```bash
   npm run web:build
   npm run server -- migrate
   ```

4. Create a project. The command shows a **project token** one time. Copy it.

   ```bash
   npm run server -- create-project example-storybook acme/example main
   ```

5. Start the server, then open http://localhost:3000:

   ```bash
   npm run server -- dev
   ```

6. In a second terminal, send the demo screenshots to the server. The first
   upload becomes the baseline. The second upload is a pull request with changes.

   ```bash
   export DEJAVIEW_API_URL=http://localhost:3000
   export DEJAVIEW_TOKEN=sw_...   # the token from step 4
   npm run dejaview -- upload -d .dejaview/demo/base --commit 1111111 --branch main --ancestors "" --wait
   npm run dejaview -- upload -d .dejaview/demo/head --commit 2222222 --branch my-change --pr 1 --ancestors 1111111 --wait
   ```

7. In the review app, open the project and then build #2.

## Set up Dejaview for your team

**The easy way, with Docker (recommended):**

1. [Build and publish the images](docs/publishing-images.md) to ghcr.io, from your laptop.
2. Create a GitHub App for sign-in (step 3 below).
3. [Deploy Dejaview](docs/self-hosting.md) on your server, for example as a
   Portainer stack. Store screenshots in AWS S3, or in your own S3 store in the
   same stack.

**On Kubernetes:** run Dejaview as one pod, with manifests for your
infrastructure repository. See [Deploy Dejaview on Kubernetes](docs/kubernetes.md).

**Without Docker:** run the server with Node.js, with S3 and a database you
already have. Follow the steps below.

### 1. Create the S3 bucket

- Create a private bucket, for example `dejaview-screenshots`. Keep "Block all public access" on.
- You do not need CORS. Browsers load screenshots through signed links.
- Do not add a lifecycle rule that deletes objects. Dejaview removes old data itself (see [Old builds and screenshots](#old-builds-and-screenshots)), and a rule could remove screenshots that the baseline still uses.

### 2. Create the database

Create a PostgreSQL 18 database and a user that owns it. Dejaview creates its
own tables, and a schema called `pgboss` for its job queue.

### 3. Create a GitHub App for sign-in and checks

1. In GitHub, go to your organisation's **Settings → Developer settings → GitHub Apps → New GitHub App**.
   For **GitHub App name**, use something like `Dejaview your-org`: the name must be unique on
   GitHub, so plain "Dejaview" is taken. The name shows on the sign-in screen and on the pull
   request comment. The check is always called **Dejaview**, whatever the app's name.
   After you create the app, you can upload a logo under **Display information**:
   [docs/images/logo/github-app-orange.png](docs/images/logo/github-app-orange.png)
   (also in `dark` and `light`).
2. Set **Callback URL** to `https://<your Dejaview address>/auth/callback`.
   Set **Setup URL** to `https://<your Dejaview address>/projects/new`, and tick
   **Redirect on update**, so GitHub sends people back to Dejaview after they install the app.
3. Under **Repository permissions**, set:
   - **Metadata: Read-only** (for sign-in),
   - **Checks: Read and write** (for the "Dejaview" check on pull requests),
   - **Pull requests: Read and write** (for the summary comment on pull requests).
4. Create the app. Then:
   - create a **client secret**,
   - under **Private keys**, click **Generate a private key**. GitHub downloads a `.pem` file.
5. Install the app on the repositories that have Storybooks.
6. Keep these for step 4: the **Client ID**, the **client secret**, the **App ID**
   (at the top of the app's page) and the `.pem` file.

If you add a permission to an app you already installed, GitHub asks
the installation's owner to accept it: open **Settings → GitHub Apps** (or
**Applications**), select the app, and click **Review request**.

### Make the check block merging

When the check works, make it required:

1. In the repository, open **Settings → Rules → Rulesets → New ruleset → New branch ruleset**.
2. **Target branches:** add `main` (or "Include default branch").
3. Turn on **Require status checks to pass**, click **Add checks**, and choose **Dejaview**.
4. Click **Create**.

Pull requests with unreviewed visual changes then cannot be merged. The check
turns green when every change is approved in Dejaview.

You can also, or instead, make the CI job itself fail, as Chromatic does: run
`dejaview upload` with `--fail-on-changes` on pull requests. The job fails
until the changes are approved and the job is re-run. Then require that job in
the ruleset instead of, or as well as, the **Dejaview** check.

| Dejaview build | Check on the pull request |
| --- | --- |
| Uploading or comparing | In progress |
| No changes | Success |
| Changes waiting for review | Action required (blocks merging) |
| All changes approved | Success |
| A change rejected, or the build failed | Failure |
| Superseded: a newer push replaced it before review | Cancelled (blocks merging if it is the newest) |

When a newer build of the same branch has been compared, older builds of that
branch that still wait for review, or were rejected, become **Superseded**. Nobody
needs to review them. The builds list hides them unless you choose **All** instead of
**Current**. Nothing is approved for you: approvals you made
carry forward to the newer build as usual, and only its check decides the pull
request.

### 4. Run the server

Run two processes from this repository: the API and the worker. Both use the
same settings (see [Settings](#settings)).

```bash
npm ci
npm run setup:browser    # only needed where screenshots are taken
npm run web:build
npm run server -- migrate
npm run server -- api      # the API and the review app
npm run server -- worker   # compares screenshots in the background
```

The server must have a public HTTPS address so GitHub can send people back
after sign-in.

### 5. Add a project for each Storybook

1. Open Dejaview and click **Add a project**.
2. Click **Install or configure the app**, and choose the repositories on GitHub.
   GitHub sends you back to Dejaview.
3. Click **Add** next to the repository. Dejaview takes the name and the
   default branch from GitHub. Only admins of a repository can add it.
4. Copy the workflow that Dejaview shows into the repository (next step).

Without the web app, use the command instead. It shows a project token one time:

```bash
npm run server -- create-project web-app my-org/web-app main
```

### 6. Run Dejaview in CI

On GitHub, use the Dejaview GitHub Action after the step that builds
Storybook. It needs no secret: with `id-token: write`, GitHub proves to
Dejaview which repository the job runs in.

```yaml
permissions:
  contents: read
  packages: read
  id-token: write
# ...
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      # ... install and build Storybook ...
      - uses: harrisondeo/dejaview@main
        with:
          api-url: ${{ vars.DEJAVIEW_API_URL }}
          viewports: 375x667,1280x800
```

See [The Dejaview GitHub Action](docs/github-action.md) for the full workflow,
the settings and access to the private repository and image.

In other CI systems, run the `dejaview-cli` Docker image yourself: see
[Send screenshots from CI](docs/self-hosting.md#send-screenshots-from-ci).

## Permissions

| Who or what | Needs | Why |
| --- | --- | --- |
| Dejaview server → S3 | `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on the bucket's objects, and `s3:ListBucket` on the bucket | Store and read screenshots. Make signed links |
| Dejaview server → PostgreSQL | Owner of its own database | Create tables and the job queue |
| CI job on GitHub Actions | `id-token: write` in the workflow | GitHub proves which repository the job runs in. Dejaview gives it an upload token for that repository's project, valid for 2 hours |
| Other CI | The project token only | Uploads go through signed links. CI never gets AWS keys |
| GitHub App | Repository permissions **Metadata: Read-only**, **Checks: Read and write**, **Pull requests: Read and write** | Sign-in and each person's access to the repository. The check and the summary comment on pull requests |
| A person who **views** builds | **Read** access to the GitHub repository | Dejaview copies access from GitHub |
| A person who **approves** changes | **Write** access to the GitHub repository | Dejaview copies access from GitHub |
| A person who **changes project settings** | **Write** access by default. The server's `SETTINGS_ACCESS` can make it `read` or `admin` | Checks and comparison settings |
| A person who **makes a new upload token or deletes a project** | **Admin** of the GitHub repository | The same people who can add the project |

The S3 permissions as an IAM policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::dejaview-screenshots/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::dejaview-screenshots"
    }
  ]
}
```

Security notes:

- Dejaview stores only a hash of each project token, so the token cannot be read back.
- Token-free uploads check GitHub's signature, that the token was made for this
  server (`PUBLIC_URL`), and the repository's name and GitHub id. A deleted
  repository's name, reused by someone else, gets no access.
- Dejaview encrypts GitHub sign-in tokens before it stores them (AES-256-GCM).
- Signed links to screenshots stop working after 1 hour.

## Settings

The server reads these from the environment, or from a `.env` file in the
repository root. `.env.example` has working values for your own computer.

| Setting | Required | Example | What it does |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | `postgres://dejaview:pw@db:5432/dejaview` | The database |
| `DATABASE_IAM_AUTH` | No | `true` | Sign in to Amazon RDS with IAM instead of a password. See [Sign in to RDS with IAM](docs/kubernetes.md#sign-in-to-rds-with-iam) |
| `PUBLIC_URL` | Yes | `https://dejaview.example.com` | The address people use. Used in sign-in links |
| `PORT` | No | `3000` | The port the server listens on. Default `3000` |
| `SESSION_SECRET` | Yes | At least 32 characters: `openssl rand -hex 32` | Encrypts stored GitHub tokens and signs upload tokens |
| `AUTH` | No | `github` | `github` (default) or `dev`. `dev` signs you in without GitHub. Use `dev` only on your own computer |
| `GITHUB_CLIENT_ID` | With `AUTH=github` | `Iv1.abc123` | From the GitHub App |
| `GITHUB_CLIENT_SECRET` | With `AUTH=github` | — | From the GitHub App |
| `GITHUB_APP_ID` | No | `123456` | From the GitHub App. With the key below, Dejaview shows a check on pull requests |
| `GITHUB_APP_PRIVATE_KEY` | No | — | The GitHub App's private key: the `.pem` file as text, or encoded as base64 (`base64 < key.pem \| tr -d '\n'`) |
| `PR_COMMENTS` | No | `false` | `true` (default): with the GitHub App, keep a comment on each pull request that lists the changed stories. `false` turns it off |
| `STORAGE` | No | `s3` | `s3` (default) or `fs` (a local folder) |
| `S3_BUCKET` | With `STORAGE=s3` | `dejaview-screenshots` | The bucket |
| `AWS_REGION` | With `STORAGE=s3` | `eu-west-2` | The bucket's region. AWS credentials come from the normal AWS sources, for example an IAM role |
| `S3_ENDPOINT` | No | `http://s3:8333` | Only for an S3-compatible store that is not AWS. Leave empty for AWS |
| `STORAGE_LINKS` | No | `proxy` | `direct` (default): browsers and CI use the S3 store's own signed links, so the store must be reachable. `proxy`: they upload and download through Dejaview, so the store can stay private |
| `S3_PUBLIC_ENDPOINT` | No | `https://s3.example.com` | Only with `STORAGE_LINKS=direct`, when browsers and CI reach the store at a different address than the server does |
| `S3_CREATE_BUCKET` | No | `true` | Create the bucket during `migrate`. For your own S3 store |
| `FS_STORAGE_DIR` | With `STORAGE=fs` | `.dejaview/storage` | The folder for screenshots |
| `SIGNING_SECRET` | No | At least 32 characters | Signs Dejaview's own links (local folder and `proxy`). Default: made from `SESSION_SECRET` |
| `RETENTION_DAYS` | No | `30` | Days to keep builds and their screenshots. Default `30`. `0` keeps everything. See [Old builds and screenshots](#old-builds-and-screenshots) |
| `SETTINGS_ACCESS` | No | `admin` | Who can change a project's settings, such as [accessibility checks](#accessibility-checks) and [story errors](#story-errors): `read` (anyone who can see the repository), `write` (default: anyone who can push to it) or `admin` (repository admins only) |

The `dejaview` command uses:

| Setting | What it does |
| --- | --- |
| `DEJAVIEW_API_URL` | The server address, for `upload` |
| `DEJAVIEW_TOKEN` | The project token, for `upload` |

## Commands

Run these from the repository root.

### Screenshots: `npm run dejaview -- <command>`

| Command | What it does |
| --- | --- |
| `capture -s <folder or URL> -o <folder>` | Takes a screenshot of every story |
| `compare-local --base <folder> --head <folder> -o <folder>` | Compares two captures and makes an HTML report. No server needed |
| `upload -d <folder>` | Sends a capture to the server |

Useful options for `capture`:

| Option | Default | What it does |
| --- | --- | --- |
| `--viewports 375x667,1280x800` | `1280x800` | Screen sizes to use |
| `--shard 1/4` | — | Takes only part of the stories, so CI can split the work |
| `--include 'button--*'` | — | Takes only stories whose ID matches |
| `--exclude 'legacy-*'` | — | Skips stories whose ID matches |
| `--verify` | Off | Takes each screenshot two times and marks stories that change between them as flaky |
| `--crop-padding 8` | `8` | Space in pixels around cropped component stories |
| `--no-a11y` | — | Skips the accessibility check |
| `--no-errors` | — | Skips the story error check |

Useful options for `upload`:

| Option | What it does |
| --- | --- |
| `--pr 12` | The pull request number. Approvals on a pull request apply to later pushes to it |
| `--wait` | Waits for the comparison and prints the result |
| `--fail-on-changes` | Waits, then fails (exit code 1) when changes need review or were rejected, like Chromatic. In GitHub Actions it also adds an annotation with the review link. After approving, re-run the job: approvals carry over and it passes |
| `--commit`, `--branch`, `--ancestors` | Set these when you run outside a git repository. Otherwise Dejaview reads them from git |
| `--build-key` | Use the same value for every shard of one CI run |
| `--storybook-dir storybook-static` | Also uploads the built Storybook, so Dejaview hosts this exact version for the build. See [Hosted Storybook](#hosted-storybook) |

### Server: `npm run server -- <command>`

| Command | What it does |
| --- | --- |
| `migrate` | Creates or updates the database tables |
| `create-project <name> [owner/repo] [main branch]` | Creates a project and shows its token one time |
| `list-projects` | Lists projects with their GitHub repository |
| `api` | Runs the API and the review app |
| `worker` | Runs the background worker that compares screenshots. It also removes old builds once a day |
| `cleanup [--dry-run]` | Removes old builds and unused screenshots now. `--dry-run` only counts them |
| `dev` | Runs the API and the worker in one process. For your own computer |

### Other commands

| Command | What it does |
| --- | --- |
| `npm run setup:browser` | Installs the Chromium version Dejaview needs |
| `npm run demo` | Builds the example Storybook two times and compares them |
| `npm run storybook` | Opens the example Storybook on port 6006 |
| `npm run web:build` | Builds the review app. The server shows it at `/` |
| `npm run web:dev` | Runs the review app with live reload on port 5173. Needs the server on port 3000 |
| `npm test` | Runs all tests. Server tests need PostgreSQL (see [Development](#development)) |
| `npm run typecheck` | Checks types in all packages |

## Writing stories for Dejaview

Dejaview decides how to take each screenshot from the story:

| Story | Screenshot |
| --- | --- |
| Normal component story | Cropped to the component, with 8 pixels of space around it |
| Story with `parameters: { layout: 'fullscreen' }` | The full page, including the part below the screen |
| Story with the tag `dejaview-page` | The full page |
| Story with the tag `dejaview-viewport` | Only what fits on the screen |
| Story with the tag `dejaview-content` | Cropped to the content, also for fullscreen stories |
| Story with the tag `no-snapshot` | No screenshot |

To keep screenshots stable, Dejaview:

- stops animations, transitions and the blinking text cursor,
- sets the clock to 1 January 2024, 12:00 UTC,
- uses the UTC time zone and the `en-GB` locale,
- waits for fonts and network requests to finish,
- hides scrollbars,
- takes screenshots until two in a row are the same.

## Review app

![A project's builds, newest first, with status, branch, commit and result](docs/images/builds.png)

- **Projects:** each project with its latest build.
- **Builds:** newest first, with status, branch, pull request, commit and result.
- **Settings:** each project's own tab. See [Project settings](#project-settings).
- **Review:** changes are grouped by Storybook folder. Filter by **To review**,
  **Approved**, **Rejected** or **All**, or search.
- **Heatmap:** in the side-by-side view, turn on **Heatmap** (or press `H`) to
  colour the New screenshot where it changed: blue where a few pixels changed,
  red where many did. The **Strength** slider fades it.
- Keyboard: `A` approve, `R` reject, `U` undo, `J` and `K` next and previous,
  `1` `2` `3` change the view, `H` heatmap, `/` search.
- You can approve a whole folder, or all changes, with one click.
- People with read access see the same screens without the approve and reject buttons.

![The Highlight view: changed pixels in red, with an outline around each change](docs/images/review-highlight.png)

Build status:

| Status | Meaning |
| --- | --- |
| Passed | No changes |
| To review | Some changes are waiting for review |
| Approved | All changes are approved |
| Rejected | At least one change is rejected |
| Failed | Dejaview could not process the build |

The first build on the main branch is approved automatically. It becomes the
first baseline. Removed stories need no review.

### Project settings

Open a project and choose the **Settings** tab:

| Section | What it has |
| --- | --- |
| Checks | The [accessibility](#accessibility-checks) and [story error](#story-errors) settings: Off, Warn or Fail |
| Comparison | The colour threshold (0 to 1, default 0.1) and the smallest change, in percent of the pixels (default 0). Apply to new builds |
| Connection | The repository and its default branch, with **Update from GitHub** for when the branch is renamed. Whether the GitHub App is installed, with a link to install it. **Make a new token** for CI that is not GitHub Actions: the old token stops working at once |
| Access | Who can do what. Dejaview has no user list of its own: it uses the repository's access on GitHub |
| Delete project | Deletes every build and review. Type the project's name to confirm |

Who can change what is in [Permissions](#permissions).

### Stats

Open a project and choose the **Stats** tab. It shows, for the last 30 days, 12 weeks or 12 months:

- **Snapshots** and **builds** per day, week or month.
- **Storage added**: new screenshots, diff images and [hosted Storybook](#hosted-storybook) files. A file seen before is stored once, so it counts once.
- **Branches**: builds, snapshots and storage for each branch.
- **Stored now**: what the project keeps in storage today.

Anyone who can see the project can see its stats. Days are in UTC. The totals stay after [cleanup](#old-builds-and-screenshots) removes old builds. After an upgrade, the server counts past builds and snapshots, then measures the screenshots already stored in the background.

### The pull request comment

With the GitHub App set up, Dejaview keeps one short comment on each pull
request that has visual changes: the result, the counts and a link to the
review. The changed stories are folded away in a collapsible list, each with
a link straight to it in the review app.

> ### 🟡 Dejaview: 2 visual changes to review
> Build #12 · 2 changed · [Open the review](#)
>
> <details><summary>2 changed stories</summary>
>
> | Story | Viewport | Change | Status |
> | --- | --- | --- | --- |
> | [Pages/Dashboard › Default](#) | 1280x800 | 4.12% | 🟡 To review |
> | [Components/Button › Primary](#) | 375x667 | 0.85% | ✅ Approved by sam |
>
> </details>

The comment is updated, not posted again, when people review and on every
new build. A pull request without visual changes, accessibility warnings or story errors gets no comment. The
comment has no screenshots: they stay private in Dejaview. Set
`PR_COMMENTS=false` to turn it off.

### When an approval carries over

An approval is for one story's screenshot, not for a commit. On a later build
of the same pull request (a new push, or a re-run), Dejaview keeps the
approval when the new screenshot:

- has exactly the same pixels as an approved one, or
- looks the same as the screenshot **a person approved**: no difference above
  the same threshold that decides what counts as a change against `main`.

Anything above that threshold is a change and needs a new review. The second
rule only compares with a person's own approval, never with an approval that
was carried over, so small differences cannot add up over many builds into a
change nobody looked at. After a merge, the build on `main` keeps the
approvals in the same way.

## Accessibility checks

After each screenshot, Dejaview checks the story with
[axe-core](https://github.com/dequelabs/axe-core), the same checker as
Storybook's accessibility add-on. It finds problems such as low colour
contrast, missing labels and wrong heading order.

![The Accessibility tab: the problem element outlined on the screenshot, with the rule and how to fix it](docs/images/accessibility.png)

Dejaview only warns about or fails on **new** problems: problems the baseline
did not have. A problem is one rule broken by one element, in one story at one
screen size. The **Accessibility** tab is always there while the check is on.
Choose **New** for the new problems, or **All** to also see those already in
the baseline. Problems already in the baseline are never counted.

Each project has a setting on its **Settings** tab in the review app. It applies to new
builds. By default, anyone with write access to the repository can change it.
The server's `SETTINGS_ACCESS` setting chooses who can: `read`, `write` or
`admin`.

| Setting | What new problems do |
| --- | --- |
| Off | Nothing. They are not shown |
| Warn (default) | They show in the review app, the pull request comment and the CI log as warnings. Builds still pass |
| Fail | They need review, like visual changes. The check stays red until each one is accepted. A rejected problem fails the build |

In the review app, open the **Accessibility** tab of a build. Each problem
shows the rule, how serious it is, a link that explains how to fix it, and
the element, outlined on the screenshot.

Accepting a problem covers only that rule on that element. On later pushes to
the same pull request, Dejaview keeps the decision only for exactly the same
problem. A new element, or another rule, needs a new review. After a merge,
the build on `main` has the problems too, so they are no longer new.

Dejaview reads the same story settings as Storybook's accessibility add-on:

| In `parameters.a11y` | What Dejaview does |
| --- | --- |
| `test: 'off'` or `disable: true` | Does not check the story |
| `test: 'todo'` | Checks the story, but its problems are only warnings, also with the Fail setting |
| `config`, `options`, `context` | Passes them to axe-core, like the add-on |

Good to know:

- When the baseline was taken before the check existed, or with `--no-a11y`,
  every problem counts as new. Run a build on `main` first.
- If axe-core cannot check a story, Dejaview shows that as a problem, so a
  story is never skipped without anyone seeing it.
- The local `compare-local` report does not show accessibility problems.
- An automated check finds only part of all accessibility problems. It does
  not replace testing with a keyboard and a screen reader.

## Story errors

While each story loads, Dejaview records:

- **Uncaught errors**: errors the story throws, and promises nothing catches.
- **Console errors**: anything the story logs with `console.error`, such as
  React warnings.
- **Failed requests**: requests that fail or answer with a 4xx or 5xx status,
  such as a missing image or font.

Like accessibility, Dejaview only warns about or fails on **new** errors: errors
the same story did not have in the baseline. The **Errors** tab's **All** filter
also shows those already in the baseline. Errors are compared by their message, or
by the address for a failed request.

The project's **Settings** tab has a **Story errors** setting with the same choices: Off,
Warn (default) or Fail. In the review app, open the **Errors** tab of a build
to see each error, where it came from, and the screenshot. Accepting an error
carries over in the same way as an accessibility problem.

Good to know:

- To skip one story, give it the `dejaview-no-errors` tag. To skip all of
  them, pass `--no-errors` to `capture`.
- Stories that do not render at all are still capture failures, as before.
- When the baseline was taken before the check existed, every error counts as
  new. Run a build on `main` first.

### Hosted Storybook

Dejaview can keep the Storybook each build was captured from, so every build
has a link to its exact version. It is off unless you ask for it: add
`--storybook-dir storybook-static` to `dejaview upload`, or
`host-storybook: true` to the GitHub Action.

- **Links:** the review page shows **Storybook ↗** for the build, and
  **Open in Storybook ↗** on each story. The link to share is
  `https://dejaview.example.com/storybook/<build id>`; add
  `?path=/story/<story id>` to open one story. The upload prints it, and the
  Action has it as the `storybook-url` output.
- **Who can open it:** the same people as the build. The link asks them to
  sign in with GitHub and checks that they can see the repository.
- **Upload cost:** files are stored once by their contents, like screenshots,
  so a build only uploads the files that changed since an earlier build. With
  shards, only shard 1 uploads it. If the upload fails, the build carries on
  without one and the CLI prints a warning.
- **Storage:** in the same store as screenshots, under `storybook/`. Files
  follow the same cleanup as screenshots: they go when no remaining build uses
  them.
- **Safety:** a Storybook runs your project's code, so Dejaview serves it in a
  sandbox (CSP `sandbox` without `allow-same-origin`). Its scripts cannot use
  the reviewer's Dejaview session. The link to the files works for 12 hours;
  the `/storybook/<build id>` link always works.

### Old builds and screenshots

The worker removes old data once a day (and one minute after it starts):

- **Builds** older than `RETENTION_DAYS` (default 30 days), with their
  reviews and diff images.
- **Hosted Storybook files** that no remaining build uses.
- **Screenshots** that no remaining build uses. A screenshot is stored once
  and shared by every build with the same pixels, so a screenshot that a newer
  build still uses always stays.

Dejaview always keeps:

- the newest accepted build on the main branch: the baseline that new pull
  requests compare with, however old it is;
- the base build of every build that stays;
- the "before" image of every diff that stays;
- screenshots that an upload used in the last 24 hours.

A pull request run on GitHub compares with the newest `main` build, so pull
requests keep working however old the branch is. To see what would go, run
`dejaview-server cleanup --dry-run`. To keep everything, set `RETENTION_DAYS=0`.

## Project layout

| Folder | What it contains |
| --- | --- |
| `packages/core` | Shared code: story lists, image comparison, changed areas |
| `packages/cli` | The `dejaview` command and the HTML report |
| `packages/server` | The API, database, storage and background worker |
| `packages/web` | The review app (React) |
| `packages/theme` | Colours, styles and icons shared by the report and the review app |
| `examples/storybook` | An example Storybook with components and full pages |
| `scripts/demo.sh` | The demo script |
| `Dockerfile` | The server image |
| `cli.Dockerfile` | The `dejaview-cli` image, for CI |
| `deploy/` | Compose files for your server (also for Portainer) |
| `scripts/publish-images.sh` | Builds the images and publishes them to ghcr.io |
| `docs/` | Guides: [publishing the images](docs/publishing-images.md) and [deploying](docs/self-hosting.md) |

## Development

```bash
npm install
npm run setup:browser
npm test
```

The server tests use the database
`postgres://dejaview:dejaview@127.0.0.1:5432/dejaview_test`. Create it like the
database in [Run the server on your computer](#run-the-server-on-your-computer).
To use a different database, set `TEST_DATABASE_URL`. If the database is not
available, the server tests are skipped.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `Missing script: "setup:browser"` | Your copy is older than this README. Run `git pull`, then `npm install` |
| `Chromium for Dejaview is not installed` | Run `npm run setup:browser` |
| `npm warn EBADENGINE Unsupported engine` | Your Node.js is too old. Install Node.js 26.15.1 or newer. With nvm: `nvm install` in the repository folder |
| `Not in a git repository` when you upload | Run inside a git repository, or set `--commit`, `--branch` and `--ancestors` |
| Every screenshot shows as changed | Screenshots were taken on a different kind of machine or browser version. Always use the same Docker image. Then approve the changes one time on `main` |
| A project does not show in the review app | Check that you have access to its GitHub repository, and that the project has the right `owner/repo` |
| You must sign in again after some hours | This is normal. GitHub App sign-in tokens expire after 8 hours |
| Fonts look different between your computer and CI | Compare only screenshots from the same machine type. Use `compare-local` on your computer, and the server for CI |

## License

Dejaview is open source under the [MIT License](LICENSE).
