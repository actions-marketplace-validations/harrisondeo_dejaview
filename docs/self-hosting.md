# Deploy Dejaview

Run Dejaview on your own server with Docker, for example as a Portainer stack.
The server pulls the pre-built images from ghcr.io.

[Back to the README](../README.md) · Before this: [Build and publish the images](publishing-images.md) · On Kubernetes: [Deploy Dejaview on Kubernetes](kubernetes.md)

## Choose a Compose file

| File | Screenshots are stored in |
| --- | --- |
| [`deploy/compose.self-hosted-s3.yml`](../deploy/compose.self-hosted-s3.yml) | Your own S3 store (SeaweedFS), in the same stack. Everything stays on your server, and the store is private |
| [`deploy/compose.aws-s3.yml`](../deploy/compose.aws-s3.yml) | An AWS S3 bucket |

Both files start PostgreSQL, the Dejaview API and review app, and the
background worker. All settings come from environment variables.

With the self-hosted S3 file, the S3 store has no public address. Browsers and
CI upload and download screenshots through Dejaview, so Dejaview is the only
address you make public.

## Before you start

- The images are published. See [Build and publish the images](publishing-images.md).
- You have a GitHub App for sign-in. See [Create a GitHub App for sign-in](../README.md#3-create-a-github-app-for-sign-in).
- You know the address people will use, for example `https://dejaview.example.com`.

## Deploy with Portainer

### 1. Add ghcr.io to Portainer

The images are private, so Portainer must sign in to pull them.

1. In Portainer, open **Registries → Add registry → Custom registry**.
2. **Name:** `ghcr`. **Registry URL:** `ghcr.io`.
3. Turn on **Authentication**. **Username:** your GitHub user. **Password:** a token with `read:packages`.
4. Click **Add registry**.

### 2. Create the stack

1. Open **Stacks → Add stack**. Name it `dejaview`.
2. Choose **Web editor**. Paste the content of the Compose file you chose.
3. Under **Environment variables**, add the variables from the table below.
   Tip: click **Advanced mode** to paste them as `NAME=value` lines.
4. Click **Deploy the stack**.

| Variable | Self-hosted S3 | AWS S3 | Value |
| --- | --- | --- | --- |
| `PUBLIC_URL` | Required | Required | Address people use, for example `https://dejaview.example.com` |
| `POSTGRES_PASSWORD` | Required | Required | Long random string |
| `SESSION_SECRET` | Required | Required | At least 32 characters. Make one with `openssl rand -hex 32` |
| `GITHUB_CLIENT_ID` | Required | Required | From your GitHub App |
| `GITHUB_CLIENT_SECRET` | Required | Required | From your GitHub App |
| `GITHUB_APP_ID` | Optional | Optional | From your GitHub App. Turns on the pull request check (see [step 6](#6-turn-on-the-pull-request-check)) |
| `GITHUB_APP_PRIVATE_KEY` | Optional | Optional | The GitHub App's private key, as base64 (see [step 6](#6-turn-on-the-pull-request-check)) |
| `PR_COMMENTS` | Optional | Optional | `false` turns off the summary comment on pull requests. Default `true` |
| `S3_ACCESS_KEY` | Required | — | Key for the S3 store. You choose it. Long random string |
| `S3_SECRET_KEY` | Required | — | Secret for the S3 store. You choose it. Long random string |
| `S3_BUCKET` | — | Required | Your bucket name |
| `AWS_REGION` | — | Required | The bucket's region, for example `eu-west-2` |
| `AWS_ACCESS_KEY_ID` | — | Required | AWS access key. See [Permissions](../README.md#permissions) |
| `AWS_SECRET_ACCESS_KEY` | — | Required | AWS secret key |
| `RETENTION_DAYS` | Optional | Optional | Days to keep builds and screenshots. Default `30`. `0` keeps everything. See [Old builds and screenshots](../README.md#old-builds-and-screenshots) |
| `DEJAVIEW_PORT` | Optional | Optional | Port for Dejaview. Default `3000` |
| `DEJAVIEW_IMAGE` | Optional | Optional | Pin a version, for example `ghcr.io/harrisondeo/dejaview:sha-1a2b3c4` |
| `AUTH` | Optional | Optional | `github` (default). `dev` signs in without GitHub: only for a quick test on a private network |

To make a long random string: `openssl rand -hex 32`

### 3. Check that it runs

In **Stacks → dejaview**, you should see:

- `db`, `api`, `worker` (and `s3` for self-hosted S3): **running**
- `migrate`: **exited** (it sets up the database, then stops)

Open your `PUBLIC_URL` in a browser.

### 4. Add a project

Add one project for each Storybook.

1. Open your `PUBLIC_URL`, sign in, and click **Add a project**.
2. Click **Install or configure the app**, and choose the repositories on GitHub.
3. Click **Add** next to the repository. Only admins of a repository can add it.
4. Copy the workflow that Dejaview shows into the repository. It needs no
   secret. See [The Dejaview GitHub Action](github-action.md).

For CI that is not GitHub Actions, the page also shows a **project token**,
one time. Or open **Containers → dejaview-api-1 → Console** and run
`dejaview-server create-project web-app my-org/web-app main`.

### 5. Put HTTPS in front

Use your normal reverse proxy (for example Nginx Proxy Manager, Traefik or
Caddy). Send your `PUBLIC_URL`, for example `dejaview.example.com`, to port
`3000` on the server. GitHub Actions must be able to reach this address,
because CI uploads screenshots to it.

Allow uploads of at least 25 MB in the proxy. In Nginx Proxy Manager, add
`client_max_body_size 25m;` under **Advanced**.

When `PUBLIC_URL` starts with `https://`, Dejaview marks its sign-in cookies as secure.

### 6. Turn on the pull request check

Dejaview can show a **Dejaview** check on each pull request. It turns green
when every change is approved, so it can block merging until visual changes
are reviewed.

1. Your GitHub App needs the permissions **Checks: Read and write** and
   **Pull requests: Read and write** (for the [summary comment](../README.md#the-pull-request-comment)), and a
   private key. See [Create a GitHub App](../README.md#3-create-a-github-app-for-sign-in-and-checks).
   Set its **Setup URL** to `<PUBLIC_URL>/projects/new`, so GitHub sends people
   back to Dejaview after they install the app.
2. Encode the private key as one line of base64, so it fits in a Portainer variable:

   ```bash
   base64 < your-app.private-key.pem | tr -d '\n'
   ```

3. In Portainer, add two variables to the stack: `GITHUB_APP_ID` (the App ID
   from the app's page) and `GITHUB_APP_PRIVATE_KEY` (the base64 text). Click
   **Update the stack**.
4. Open a pull request. The **Dejaview** check appears while CI uploads, and
   shows the result when the comparison is done. When there are visual
   changes, a comment lists them.
5. To make it block merging, add it as a required check. See
   [Make the check block merging](../README.md#make-the-check-block-merging).

If the check does not appear, the `api` and `worker` logs say why, for
example when the app is not installed on the repository or lacks the Checks
permission.

## Deploy without Portainer

On the server, put the Compose file and a `.env` file with the variables
above in one folder. Sign in to ghcr.io (see
[The packages are private](publishing-images.md#the-packages-are-private)). Then:

```bash
docker compose -f compose.self-hosted-s3.yml up -d
docker compose -f compose.self-hosted-s3.yml exec api dejaview-server create-project web-app my-org/web-app main
```

## Update Dejaview

1. Publish new images. See [Build and publish the images](publishing-images.md).
2. In Portainer, open **Stacks → dejaview**, click **Update the stack**, turn on
   **Re-pull image and redeploy**, and click **Update**.

The database update runs by itself when the stack starts.

## Send screenshots from CI

Use the `dejaview-cli` image, so screenshots always come from the same browser
and fonts. Run it in the folder that has your built Storybook:

```bash
docker run --rm -v "$PWD:/work" --user "$(id -u):$(id -g)" \
  ghcr.io/harrisondeo/dejaview-cli:latest \
  capture -s storybook-static -o .dejaview/capture --viewports 375x667,1280x800

docker run --rm -v "$PWD:/work" \
  -e DEJAVIEW_API_URL=https://dejaview.example.com -e DEJAVIEW_TOKEN=sw_... \
  ghcr.io/harrisondeo/dejaview-cli:latest \
  upload -d .dejaview/capture --pr 12
```

On GitHub, the [Dejaview GitHub Action](github-action.md) runs these steps
for you, with the right options for pull requests and re-runs.

In other CI systems, give `upload` the pull request's commit, branch and
number (`--commit`, `--branch`, `--pr`), a `--build-key` that is new for each
run, and `--fail-on-changes` to fail the job while changes wait for review.
Check out the full git history, so Dejaview can find the baseline.

## Moving from Snapwise

Dejaview was called Snapwise. To move a running Snapwise server:

1. Publish the new images: `ghcr.io/<owner>/dejaview` and `ghcr.io/<owner>/dejaview-cli`.
   See [Build and publish the images](publishing-images.md). Do this first: the
   GitHub Action now uses the `dejaview-cli` image. New packages are private:
   give your repositories access to `dejaview-cli` again, as in
   [The Dejaview GitHub Action](github-action.md#before-you-start), and update the
   ghcr.io registry in Portainer if it is limited to the old image names.
2. In Portainer, open the stack and keep its name. Replace the Compose file with
   the new one, and add these environment variables, so Dejaview uses your existing data:

   | Variable | Value | Why |
   | --- | --- | --- |
   | `DB_NAME` | `snapwise` | The database user and name already in your database volume |
   | `S3_BUCKET` | `snapwise` | Self-hosted S3 only: the bucket that holds your screenshots |

   Then click **Update the stack**.
3. In each repository's ruleset, the required check is now called **Dejaview**.
   Replace **Snapwise** with **Dejaview**, or pull requests wait for a check that never comes.
4. In workflows, change `uses: harrisondeo/snapwise@main` to `uses: harrisondeo/dejaview@main`.
   The old address still works after the GitHub repository is renamed.
5. Optional: rename the GitHub App to Dejaview in its settings.

These old names still work, so nothing else has to change at once:
`SNAPWISE_TOKEN` and `SNAPWISE_API_URL`, story tags such as `snapwise-page` and
`snapwise-no-errors`, `SNAPWISE_PORT`, and the `snapwise-server` command.
People stay signed in.

## Back up and restore

Run these on the server. The names assume the stack is called `dejaview`.

### Back up

```bash
# The database
docker exec dejaview-db-1 pg_dump -U dejaview dejaview > dejaview-database.sql

# The screenshots (self-hosted S3). Use your S3_ACCESS_KEY and S3_SECRET_KEY.
docker run --rm --network dejaview_default -v "$PWD/dejaview-objects:/backup" \
  -e RCLONE_CONFIG_SW_TYPE=s3 -e RCLONE_CONFIG_SW_PROVIDER=SeaweedFS \
  -e RCLONE_CONFIG_SW_ENDPOINT=http://s3:8333 \
  -e RCLONE_CONFIG_SW_ACCESS_KEY_ID=<S3_ACCESS_KEY> \
  -e RCLONE_CONFIG_SW_SECRET_ACCESS_KEY=<S3_SECRET_KEY> \
  rclone/rclone copy sw:dejaview /backup
```

With AWS S3, turn on versioning or AWS Backup for the bucket instead.

### Restore

Deploy the stack with the same environment variables first. Then:

```bash
# 1. Stop Dejaview
docker stop dejaview-api-1 dejaview-worker-1

# 2. Replace the database
docker exec dejaview-db-1 psql -U dejaview -d postgres \
  -c "DROP DATABASE dejaview WITH (FORCE);" -c "CREATE DATABASE dejaview OWNER dejaview;"
docker exec -i dejaview-db-1 psql -q -U dejaview -d dejaview < dejaview-database.sql

# 3. Copy the screenshots back (self-hosted S3)
docker run --rm --network dejaview_default -v "$PWD/dejaview-objects:/backup:ro" \
  -e RCLONE_CONFIG_SW_TYPE=s3 -e RCLONE_CONFIG_SW_PROVIDER=SeaweedFS \
  -e RCLONE_CONFIG_SW_ENDPOINT=http://s3:8333 \
  -e RCLONE_CONFIG_SW_ACCESS_KEY_ID=<S3_ACCESS_KEY> \
  -e RCLONE_CONFIG_SW_SECRET_ACCESS_KEY=<S3_SECRET_KEY> \
  rclone/rclone copy /backup sw:dejaview

# 4. Start Dejaview
docker start dejaview-api-1 dejaview-worker-1
```

### Upgrade from PostgreSQL 16

The compose files now use PostgreSQL 18, with a new `database18` volume.
PostgreSQL 18 cannot read the old data, so copy it across:

1. Back up the database while the old stack runs (see [Back up](#back-up)).
2. Update the stack with the new compose file. It starts with an empty database.
3. Do steps 1, 2 and 4 of [Restore](#restore). The screenshots do not change.
4. Check that the review app shows your builds. Then delete the old `dejaview_database` volume.

## Limits

- The worker removes builds older than `RETENTION_DAYS` (default 30 days) and screenshots nobody uses, once a day. To see what it would remove, run `dejaview-server cleanup --dry-run` in the `worker` container.
- The self-hosted S3 store is one SeaweedFS server, with no copy on another machine. Back it up.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `denied` or `unauthorized` when the stack pulls an image | Add ghcr.io to Portainer with a token that has `read:packages`. See [step 1](#1-add-ghcrio-to-portainer) |
| The stack does not deploy, and names a variable | Add that environment variable to the stack |
| `migrate` fails with a password error | PostgreSQL keeps the password from the first start. Use the first `POSTGRES_PASSWORD` again, or delete the `dejaview_database18` volume (this deletes all data) |
| A project does not show in the review app after you sign in | Dejaview shows a project only when GitHub says you can read its repository. Check that the Dejaview GitHub App is installed on that repository (**GitHub → Settings → Developer settings → GitHub Apps → your app → Install App → Configure**). Run `dejaview-server list-projects` in the `api` container to check the project's repository name. The `api` log says why a project is hidden |
| Sign-in works, but you use an OAuth App | Use a GitHub App instead. An OAuth App cannot see private repositories, so their projects stay hidden |
| `Could not reach …` during upload | CI cannot reach that address. With the self-hosted S3 file it must be your `PUBLIC_URL`. Check that it works from outside your network |
| `413` errors during upload | Your reverse proxy refuses large uploads. Allow at least 25 MB (see [step 5](#5-put-https-in-front)) |
| Sign-in fails | The GitHub App's callback URL must be `<PUBLIC_URL>/auth/callback` |
| No summary comment on a pull request | The comment needs the GitHub App permission **Pull requests: Read and write**, accepted on the installation. A pull request without visual changes gets no comment. The `api` log says what GitHub answered |
| No **Dejaview** check on pull requests | Check that `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are set, that the GitHub App has **Checks: Read and write**, and that the installation accepted it. The `api` log says what GitHub answered |
| Every screenshot shows as changed | The screenshots came from a different browser or machine. Always use the `dejaview-cli` image. Then approve the changes one time on `main` |
