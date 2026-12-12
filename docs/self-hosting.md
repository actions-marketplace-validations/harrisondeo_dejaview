# Self-host Snapwise with Docker

This guide runs all of Snapwise on infrastructure you control, with pre-built
Docker images. It works the same way as a production setup.

[Back to the README](../README.md)

## What you get

Docker Compose runs:

| Container | What it does |
| --- | --- |
| `db` | PostgreSQL 16. Stores builds, approvals and the job queue |
| `s3` | Optional. SeaweedFS, an open source store that works like S3. Stores screenshots |
| `migrate` | Creates or updates the database tables and the bucket, then stops |
| `api` | The Snapwise API and review app, on port 3000 |
| `worker` | Compares screenshots in the background |

For screenshots, choose one:

- **Option A: your own S3 store.** SeaweedFS runs in the same Compose setup. No cloud services.
- **Option B: AWS S3.** Snapwise uses a bucket in your AWS account.

Snapwise uses the S3 API in both options, in the same way.

## The images

| Image | What it is | Where it runs |
| --- | --- | --- |
| `ghcr.io/harrisondeo/snapwise` | The server, worker and review app | Your server |
| `ghcr.io/harrisondeo/snapwise-cli` | The `snapwise` command, with Chromium | CI, or your computer |

The images are published to GitHub Container Registry (ghcr.io) from a laptop
with `scripts/publish-images.sh`. See [Publish the images](#publish-the-images).
The packages are private to start with, so every machine that pulls them must
sign in to ghcr.io first.

## What you need

| You need | Details |
| --- | --- |
| A machine | Linux is best. macOS and Windows work with Docker Desktop |
| Docker | Docker Engine 24 or newer, with Docker Compose 2.20 or newer (`docker compose version`) |
| Memory and CPU | We suggest 2 CPUs and 4 GB of memory to start. More CPUs make comparisons faster |
| Disk (Option A) | In the example Storybook a screenshot is about 18 KB. Full pages are bigger. Snapwise stores each different image one time. Start with 20 GB and check how fast it grows |
| Web addresses | For a team: one HTTPS address for Snapwise, and for Option A one for the S3 store, for example `snapwise.example.com` and `s3.snapwise.example.com` |
| A GitHub App | For sign-in. See [Create a GitHub App for sign-in](../README.md#3-create-a-github-app-for-sign-in) |
| A GitHub token | To pull the private images. See [Sign in to ghcr.io](#sign-in-to-ghcrio) |
| Network | Browsers and CI must reach Snapwise and the S3 store. The server must reach `github.com` and `api.github.com` |

## Install

### 1. Get the Compose files

You need the `deploy` folder of this repository:

```bash
git clone https://github.com/harrisondeo/pixelproof.git snapwise
cd snapwise/deploy
```

### 2. Sign in to ghcr.io

See [Sign in to ghcr.io](#sign-in-to-ghcrio). You do this one time on each machine.

### 3. Create the settings file

```bash
cp .env.example .env
```

Open `deploy/.env`. Change every value marked `CHANGE`. Make each secret long
and random:

```bash
openssl rand -hex 32
```

Then choose the storage option.

**Option A: your own S3 store.** Keep the Option A lines. Choose the store's
keys yourself (`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`). Set
`S3_PUBLIC_ENDPOINT` to the address browsers and CI use to reach the store.

**Option B: AWS S3.** Delete the Option A lines and use the Option B lines.
Create the bucket and the access keys first. See
[Permissions](../README.md#permissions) for the IAM policy.

| Setting | What to set |
| --- | --- |
| `PUBLIC_URL` | The address people use, for example `https://snapwise.example.com` |
| `POSTGRES_PASSWORD`, `SESSION_SECRET` | Long random strings |
| `AUTH` | `github` for a team. `dev` to try Snapwise without GitHub |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | From your GitHub App |
| `SNAPWISE_IMAGE` | Optional. Pin a version, for example `ghcr.io/harrisondeo/snapwise:sha-1a2b3c4` |

> `AUTH=dev` lets anyone who can open the page approve changes. Use it only
> on your own computer or a private network.

### 4. Start

```bash
docker compose up -d
```

Check that everything runs:

```bash
docker compose ps -a
```

`db`, `api`, `worker` (and `s3` in Option A) should be **running**. `migrate`
should be **exited (0)**. Then open your `PUBLIC_URL`.

### 5. Create a project

Create one project for each Storybook. The command shows a project token one
time. Copy it.

```bash
docker compose run --rm api create-project web-app my-org/web-app main
```

The arguments are: project name, GitHub repository (`owner/name`), main branch.

### 6. Send screenshots from CI

Use the `snapwise-cli` image, so screenshots always come from the same browser
and fonts. Run it in the folder that has your built Storybook:

```bash
# Take screenshots
docker run --rm -v "$PWD:/work" --user "$(id -u):$(id -g)" \
  ghcr.io/harrisondeo/snapwise-cli:latest \
  capture -s storybook-static -o .snapwise/capture --viewports 375x667,1280x800

# Upload them
docker run --rm -v "$PWD:/work" \
  -e SNAPWISE_API_URL=https://snapwise.example.com -e SNAPWISE_TOKEN=sw_... \
  ghcr.io/harrisondeo/snapwise-cli:latest \
  upload -d .snapwise/capture --pr 12
```

An example GitHub Actions job is in [CI example](#ci-example).

## Sign in to ghcr.io

The images are private, so Docker must sign in before it can pull them.

1. In GitHub, go to **Settings → Developer settings → Personal access tokens → Tokens (classic)**.
2. Create a token with the scope **`read:packages`**. To publish images, also add **`write:packages`**.
3. On the machine, sign in:

   ```bash
   echo "<token>" | docker login ghcr.io -u <your GitHub user> --password-stdin
   ```

To let other people pull the images, add them in the package settings on
GitHub (**Package settings → Manage access**), or make the packages public.

## Publish the images

Run this on your laptop, in the repository root. It builds both images for
Intel/AMD and ARM machines and pushes them to ghcr.io:

```bash
docker login ghcr.io -u <your GitHub user>     # token with write:packages
scripts/publish-images.sh
```

Each image gets two tags: `latest`, and `sha-<commit>` for the commit it was
built from. Use the `sha-` tag to pin a version.

| Setting | Default | What it does |
| --- | --- | --- |
| `GHCR_OWNER` | `harrisondeo` | The GitHub user or organisation that owns the images |
| `PLATFORMS` | `linux/amd64,linux/arm64` | The platforms to build |
| `EXTRA_BUILD_ARGS` | — | Extra `docker build` options, for example `--build-arg HTTPS_PROXY=http://proxy:3128` |

To build without publishing, for this computer only:

```bash
scripts/publish-images.sh --no-push
```

If you change `GHCR_OWNER`, also set `SNAPWISE_IMAGE` in `deploy/.env` and use
the new image names in CI.

## Build from source instead

To build the server image on the server, without ghcr.io:

```bash
cd deploy
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

## Add HTTPS

Put a web server with HTTPS in front of Snapwise and, in Option A, in front of
the S3 store. This example uses [Caddy](https://caddyserver.com), which gets
certificates for you. It is an example: change the addresses and test it on
your network.

`deploy/Caddyfile`:

```
snapwise.example.com {
    reverse_proxy api:3000
}

s3.snapwise.example.com {
    reverse_proxy s3:8333
}
```

Add this service to `deploy/docker-compose.yml`, and `caddy-data:` under
`volumes:` at the end of the file:

```yaml
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
    depends_on:
      - api
```

In `deploy/.env`, set `PUBLIC_URL=https://snapwise.example.com` and
`S3_PUBLIC_ENDPOINT=https://s3.snapwise.example.com`. You can then remove the
`ports` sections of `api` and `s3`, so they are only reachable through Caddy.

When `PUBLIC_URL` starts with `https://`, Snapwise marks its sign-in cookies as
secure.

## Day-to-day tasks

Run these in the `deploy` folder.

| Task | Command |
| --- | --- |
| See the logs | `docker compose logs -f api worker` |
| Stop Snapwise | `docker compose stop` |
| Start Snapwise | `docker compose start` |
| Update to the newest images | `docker compose pull` then `docker compose up -d` (the database update runs by itself) |
| Create another project | `docker compose run --rm api create-project <name> <owner/repo> <branch>` |

`docker compose down` removes the containers but keeps your data. Do not add
`-v` unless you want to delete all data.

## Back up

Back up the database every day, for example with `cron`. Run in the `deploy` folder:

```bash
docker compose exec -T db pg_dump -U snapwise snapwise > snapwise-database.sql
```

Back up the screenshots:

- **Option A (SeaweedFS):** stop the store for a moment, so the files are complete:

  ```bash
  docker compose stop s3
  docker compose run --rm -T --no-deps --entrypoint tar s3 czf - -C /data . > snapwise-objects.tgz
  docker compose start s3
  ```

- **Option B (AWS S3):** turn on versioning or AWS Backup for the bucket.

Copy the backup files to a safe place.

## Restore

To restore on a new machine, or after you deleted the data. Run in the
`deploy` folder, with the same `deploy/.env` as before:

```bash
# 1. Start only the database
docker compose up -d db

# 2. Restore the database (wait a few seconds after step 1)
docker compose exec -T db psql -q -U snapwise -d snapwise < snapwise-database.sql

# 3. Option A only: restore the screenshots
docker compose run --rm -T --no-deps --entrypoint tar s3 xzf - -C /data < snapwise-objects.tgz

# 4. Start everything
docker compose up -d
```

## CI example

An example GitHub Actions job for a repository with a Storybook. It is an
example: change the names, and test it on a branch first.

Add the secret `SNAPWISE_TOKEN` (the project token) and the variable
`SNAPWISE_API_URL` to the repository. Because the images are private, also
give this repository access to the `snapwise-cli` package: on GitHub, open
the package, then **Package settings → Manage Actions access**.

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
          ghcr.io/harrisondeo/snapwise-cli:latest
          upload -d .snapwise/capture
          --commit "${{ github.event.pull_request.head.sha }}"
          --branch "${{ github.head_ref }}"
          --pr "${{ github.event.pull_request.number }}"
          --wait
```

To make `main` the baseline, run the same job on pushes to `main`, without
the `--pr` option.

## Limits of this setup

- **Old screenshots are not deleted yet.** Watch the disk space. Automatic
  clean-up is planned.
- **Option A runs one SeaweedFS server.** It has no copy of the data on another
  machine, so back it up.
- **The pass or fail check on pull requests is not built yet.** Reviewers open
  the build in Snapwise for now.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `denied` or `unauthorized` when Docker pulls an image | Sign in to ghcr.io. See [Sign in to ghcr.io](#sign-in-to-ghcrio). Check the token has `read:packages` |
| `migrate` fails with a password error | PostgreSQL keeps the password from the first start. If you changed `POSTGRES_PASSWORD` later, change it back, or delete the database volume to start again (this deletes all data) |
| Uploads fail, or screenshots do not load in the review app | Browsers and CI must reach `S3_PUBLIC_ENDPOINT`. Open it in a browser: you should get an `AccessDenied` message, not a connection error |
| `migrate` fails with an S3 error in Option B | Check the bucket name, region and keys, and that `S3_ENDPOINT` is empty |
| The page opens but sign-in fails | The GitHub App's callback URL must be `<PUBLIC_URL>/auth/callback` |
| Every screenshot shows as changed | The screenshots were taken with a different browser or machine. Always use the `snapwise-cli` image. Then approve the changes one time on `main` |
| A port is already in use | Set `SNAPWISE_PORT` or `S3_PORT` in `deploy/.env` to a free port, and change the addresses to match |
