# Deploy Snapwise

Run Snapwise on your own server with Docker, for example as a Portainer stack.
The server pulls the pre-built images from ghcr.io.

[Back to the README](../README.md) · Before this: [Build and publish the images](publishing-images.md)

## Choose a Compose file

| File | Screenshots are stored in |
| --- | --- |
| [`deploy/compose.self-hosted-s3.yml`](../deploy/compose.self-hosted-s3.yml) | Your own S3 store (SeaweedFS), in the same stack. Everything stays on your server, and the store is private |
| [`deploy/compose.aws-s3.yml`](../deploy/compose.aws-s3.yml) | An AWS S3 bucket |

Both files start PostgreSQL, the Snapwise API and review app, and the
background worker. All settings come from environment variables.

With the self-hosted S3 file, the S3 store has no public address. Browsers and
CI upload and download screenshots through Snapwise, so Snapwise is the only
address you make public.

## Before you start

- The images are published. See [Build and publish the images](publishing-images.md).
- You have a GitHub App for sign-in. See [Create a GitHub App for sign-in](../README.md#3-create-a-github-app-for-sign-in).
- You know the address people will use, for example `https://snapwise.example.com`.

## Deploy with Portainer

### 1. Add ghcr.io to Portainer

The images are private, so Portainer must sign in to pull them.

1. In Portainer, open **Registries → Add registry → Custom registry**.
2. **Name:** `ghcr`. **Registry URL:** `ghcr.io`.
3. Turn on **Authentication**. **Username:** your GitHub user. **Password:** a token with `read:packages`.
4. Click **Add registry**.

### 2. Create the stack

1. Open **Stacks → Add stack**. Name it `snapwise`.
2. Choose **Web editor**. Paste the content of the Compose file you chose.
3. Under **Environment variables**, add the variables from the table below.
   Tip: click **Advanced mode** to paste them as `NAME=value` lines.
4. Click **Deploy the stack**.

| Variable | Self-hosted S3 | AWS S3 | Value |
| --- | --- | --- | --- |
| `PUBLIC_URL` | Required | Required | Address people use, for example `https://snapwise.example.com` |
| `POSTGRES_PASSWORD` | Required | Required | Long random string |
| `SESSION_SECRET` | Required | Required | Long random string |
| `GITHUB_CLIENT_ID` | Required | Required | From your GitHub App |
| `GITHUB_CLIENT_SECRET` | Required | Required | From your GitHub App |
| `GITHUB_APP_ID` | Optional | Optional | From your GitHub App. Turns on the pull request check (see [step 6](#6-turn-on-the-pull-request-check)) |
| `GITHUB_APP_PRIVATE_KEY` | Optional | Optional | The GitHub App's private key, as base64 (see [step 6](#6-turn-on-the-pull-request-check)) |
| `S3_ACCESS_KEY` | Required | — | Key for the S3 store. You choose it. Long random string |
| `S3_SECRET_KEY` | Required | — | Secret for the S3 store. You choose it. Long random string |
| `S3_BUCKET` | — | Required | Your bucket name |
| `AWS_REGION` | — | Required | The bucket's region, for example `eu-west-2` |
| `AWS_ACCESS_KEY_ID` | — | Required | AWS access key. See [Permissions](../README.md#permissions) |
| `AWS_SECRET_ACCESS_KEY` | — | Required | AWS secret key |
| `RETENTION_DAYS` | Optional | Optional | Days to keep builds and screenshots. Default `30`. `0` keeps everything. See [Old builds and screenshots](../README.md#old-builds-and-screenshots) |
| `SNAPWISE_PORT` | Optional | Optional | Port for Snapwise. Default `3000` |
| `SNAPWISE_IMAGE` | Optional | Optional | Pin a version, for example `ghcr.io/harrisondeo/snapwise:sha-1a2b3c4` |
| `AUTH` | Optional | Optional | `github` (default). `dev` signs in without GitHub: only for a quick test on a private network |

To make a long random string: `openssl rand -hex 32`

### 3. Check that it runs

In **Stacks → snapwise**, you should see:

- `db`, `api`, `worker` (and `s3` for self-hosted S3): **running**
- `migrate`: **exited** (it sets up the database, then stops)

Open your `PUBLIC_URL` in a browser.

### 4. Create a project

Create one project for each Storybook.

1. Open **Containers → snapwise-api-1 → Console**. Click **Connect**.
2. Run:

   ```
   snapwise-server create-project web-app my-org/web-app main
   ```

   The arguments are: project name, GitHub repository (`owner/name`), main branch.
3. Copy the **project token**. It is shown one time. CI uses it to upload screenshots.

### 5. Put HTTPS in front

Use your normal reverse proxy (for example Nginx Proxy Manager, Traefik or
Caddy). Send your `PUBLIC_URL`, for example `snapwise.example.com`, to port
`3000` on the server. GitHub Actions must be able to reach this address,
because CI uploads screenshots to it.

Allow uploads of at least 25 MB in the proxy. In Nginx Proxy Manager, add
`client_max_body_size 25m;` under **Advanced**.

When `PUBLIC_URL` starts with `https://`, Snapwise marks its sign-in cookies as secure.

### 6. Turn on the pull request check

Snapwise can show a **Snapwise** check on each pull request. It turns green
when every change is approved, so it can block merging until visual changes
are reviewed.

1. Your GitHub App needs the permission **Checks: Read and write**, and a
   private key. See [Create a GitHub App](../README.md#3-create-a-github-app-for-sign-in-and-checks).
2. Encode the private key as one line of base64, so it fits in a Portainer variable:

   ```bash
   base64 < your-app.private-key.pem | tr -d '\n'
   ```

3. In Portainer, add two variables to the stack: `GITHUB_APP_ID` (the App ID
   from the app's page) and `GITHUB_APP_PRIVATE_KEY` (the base64 text). Click
   **Update the stack**.
4. Open a pull request. The **Snapwise** check appears while CI uploads, and
   shows the result when the comparison is done.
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
docker compose -f compose.self-hosted-s3.yml exec api snapwise-server create-project web-app my-org/web-app main
```

## Update Snapwise

1. Publish new images. See [Build and publish the images](publishing-images.md).
2. In Portainer, open **Stacks → snapwise**, click **Update the stack**, turn on
   **Re-pull image and redeploy**, and click **Update**.

The database update runs by itself when the stack starts.

## Send screenshots from CI

Use the `snapwise-cli` image, so screenshots always come from the same browser
and fonts. Run it in the folder that has your built Storybook:

```bash
docker run --rm -v "$PWD:/work" --user "$(id -u):$(id -g)" \
  ghcr.io/harrisondeo/snapwise-cli:latest \
  capture -s storybook-static -o .snapwise/capture --viewports 375x667,1280x800

docker run --rm -v "$PWD:/work" \
  -e SNAPWISE_API_URL=https://snapwise.example.com -e SNAPWISE_TOKEN=sw_... \
  ghcr.io/harrisondeo/snapwise-cli:latest \
  upload -d .snapwise/capture --pr 12
```

### CI example

An example GitHub Actions job. It is an example: change the names, and test
it on a branch first.

Add the secret `SNAPWISE_TOKEN` (the project token) and the variable
`SNAPWISE_API_URL` to the repository. Because the images are private, also
give the repository access to the `snapwise-cli` package: open the package on
GitHub, then **Package settings → Manage Actions access**.

```yaml
name: Visual tests
on: [pull_request]

permissions:
  contents: read
  packages: read

jobs:
  snapwise:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # Snapwise needs the history to find the baseline
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm run build-storybook
      - name: Sign in to ghcr.io
        run: echo "${{ secrets.GITHUB_TOKEN }}" | docker login ghcr.io -u "${{ github.actor }}" --password-stdin
      - name: Take screenshots
        run: >
          docker run --rm -v "$PWD:/work" --user "$(id -u):$(id -g)"
          ghcr.io/harrisondeo/snapwise-cli:latest
          capture -s storybook-static -o .snapwise/capture --viewports 375x667,1280x800
      - name: Upload
        run: >
          docker run --rm -v "$PWD:/work"
          -e SNAPWISE_API_URL="${{ vars.SNAPWISE_API_URL }}"
          -e SNAPWISE_TOKEN="${{ secrets.SNAPWISE_TOKEN }}"
          -e GITHUB_ACTIONS
          ghcr.io/harrisondeo/snapwise-cli:latest
          upload -d .snapwise/capture
          --commit "${{ github.event.pull_request.head.sha }}"
          --branch "${{ github.head_ref }}"
          --pr "${{ github.event.pull_request.number }}"
          --build-key "${{ github.run_id }}-${{ github.run_attempt }}"
          --fail-on-changes
```

With `--fail-on-changes`, the job fails when visual changes need review, like
Chromatic. Approve the changes in Snapwise, then click **Re-run jobs**: the
approvals carry over to the new build and the job passes. The `--build-key`
gives each re-run its own build.

To make `main` the baseline, run the same job on pushes to `main`, without the
`--pr` and `--fail-on-changes` options.

## Back up and restore

Run these on the server. The names assume the stack is called `snapwise`.

### Back up

```bash
# The database
docker exec snapwise-db-1 pg_dump -U snapwise snapwise > snapwise-database.sql

# The screenshots (self-hosted S3). Use your S3_ACCESS_KEY and S3_SECRET_KEY.
docker run --rm --network snapwise_default -v "$PWD/snapwise-objects:/backup" \
  -e RCLONE_CONFIG_SW_TYPE=s3 -e RCLONE_CONFIG_SW_PROVIDER=SeaweedFS \
  -e RCLONE_CONFIG_SW_ENDPOINT=http://s3:8333 \
  -e RCLONE_CONFIG_SW_ACCESS_KEY_ID=<S3_ACCESS_KEY> \
  -e RCLONE_CONFIG_SW_SECRET_ACCESS_KEY=<S3_SECRET_KEY> \
  rclone/rclone copy sw:snapwise /backup
```

With AWS S3, turn on versioning or AWS Backup for the bucket instead.

### Restore

Deploy the stack with the same environment variables first. Then:

```bash
# 1. Stop Snapwise
docker stop snapwise-api-1 snapwise-worker-1

# 2. Replace the database
docker exec snapwise-db-1 psql -U snapwise -d postgres \
  -c "DROP DATABASE snapwise WITH (FORCE);" -c "CREATE DATABASE snapwise OWNER snapwise;"
docker exec -i snapwise-db-1 psql -q -U snapwise -d snapwise < snapwise-database.sql

# 3. Copy the screenshots back (self-hosted S3)
docker run --rm --network snapwise_default -v "$PWD/snapwise-objects:/backup:ro" \
  -e RCLONE_CONFIG_SW_TYPE=s3 -e RCLONE_CONFIG_SW_PROVIDER=SeaweedFS \
  -e RCLONE_CONFIG_SW_ENDPOINT=http://s3:8333 \
  -e RCLONE_CONFIG_SW_ACCESS_KEY_ID=<S3_ACCESS_KEY> \
  -e RCLONE_CONFIG_SW_SECRET_ACCESS_KEY=<S3_SECRET_KEY> \
  rclone/rclone copy /backup sw:snapwise

# 4. Start Snapwise
docker start snapwise-api-1 snapwise-worker-1
```

## Limits

- The worker removes builds older than `RETENTION_DAYS` (default 30 days) and screenshots nobody uses, once a day. To see what it would remove, run `snapwise-server cleanup --dry-run` in the `worker` container.
- The self-hosted S3 store is one SeaweedFS server, with no copy on another machine. Back it up.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `denied` or `unauthorized` when the stack pulls an image | Add ghcr.io to Portainer with a token that has `read:packages`. See [step 1](#1-add-ghcrio-to-portainer) |
| The stack does not deploy, and names a variable | Add that environment variable to the stack |
| `migrate` fails with a password error | PostgreSQL keeps the password from the first start. Use the first `POSTGRES_PASSWORD` again, or delete the `snapwise_database` volume (this deletes all data) |
| A project does not show in the review app after you sign in | Snapwise shows a project only when GitHub says you can read its repository. Check that the Snapwise GitHub App is installed on that repository (**GitHub → Settings → Developer settings → GitHub Apps → your app → Install App → Configure**). Run `snapwise-server list-projects` in the `api` container to check the project's repository name. The `api` log says why a project is hidden |
| Sign-in works, but you use an OAuth App | Use a GitHub App instead. An OAuth App cannot see private repositories, so their projects stay hidden |
| `Could not reach …` during upload | CI cannot reach that address. With the self-hosted S3 file it must be your `PUBLIC_URL`. Check that it works from outside your network |
| `413` errors during upload | Your reverse proxy refuses large uploads. Allow at least 25 MB (see [step 5](#5-put-https-in-front)) |
| Sign-in fails | The GitHub App's callback URL must be `<PUBLIC_URL>/auth/callback` |
| No **Snapwise** check on pull requests | Check that `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are set, that the GitHub App has **Checks: Read and write**, and that the installation accepted it. The `api` log says what GitHub answered |
| Every screenshot shows as changed | The screenshots came from a different browser or machine. Always use the `snapwise-cli` image. Then approve the changes one time on `main` |
