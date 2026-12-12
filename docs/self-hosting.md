# Self-host Snapwise with Docker

This guide runs all of Snapwise on one machine that you control. You do not
need S3 or any other cloud service. Docker runs:

- the database (PostgreSQL),
- the Snapwise server and review app,
- the background worker that compares screenshots.

Screenshots are stored in a Docker volume on the same machine.

[Back to the README](../README.md)

## Is there a ready-made image?

Not yet. You build the image from this repository with one command (step 3
below). The build takes a few minutes the first time.

## What you need

| You need | Details |
| --- | --- |
| A machine | Linux is best. macOS and Windows work with Docker Desktop |
| Docker | Docker Engine 24 or newer, with Docker Compose version 2 (`docker compose`) |
| Memory and CPU | We suggest 2 CPUs and 4 GB of memory to start. More CPUs make comparisons faster |
| Disk | In the example Storybook a screenshot is about 18 KB. Full pages are bigger. Snapwise stores each different image one time. Start with 20 GB and check how fast it grows |
| A web address | For a team: a domain name, for example `snapwise.example.com`, with HTTPS |
| Network | People's browsers and your CI must reach the server. The server must reach `github.com` and `api.github.com` for sign-in |

## What runs

| Container | What it does |
| --- | --- |
| `db` | PostgreSQL 16. Stores builds, approvals and the job queue |
| `migrate` | Creates or updates the database tables, then stops |
| `api` | The API and the review app, on port 3000 |
| `worker` | Compares screenshots in the background |

| Volume | What it stores |
| --- | --- |
| `snapwise_database` | The database |
| `snapwise_screenshots` | All screenshots, diff images and masks |

## Install

### 1. Get the code

```bash
git clone https://github.com/harrisondeo/pixelproof.git snapwise
cd snapwise/deploy
```

### 2. Create the settings file

```bash
cp .env.example .env
```

Open `deploy/.env` and change these values:

| Setting | What to set |
| --- | --- |
| `PUBLIC_URL` | The address people use, for example `https://snapwise.example.com`. Use `http://localhost:3000` to try it on your own computer |
| `POSTGRES_PASSWORD` | A long random string |
| `SESSION_SECRET` | A long random string |
| `SIGNING_SECRET` | A long random string |
| `AUTH` | `github` for a team. `dev` to try Snapwise without GitHub |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | From your GitHub App. See [Create a GitHub App for sign-in](../README.md#3-create-a-github-app-for-sign-in) |

To make a long random string:

```bash
openssl rand -hex 32
```

> `AUTH=dev` lets anyone who can open the page approve changes. Use it only
> on your own computer or a private network.

### 3. Build and start

```bash
docker compose up -d --build
```

Check that everything runs:

```bash
docker compose ps -a
```

You should see `db`, `api` and `worker` as **running**, and `migrate` as
**exited (0)**. Then open your `PUBLIC_URL` in a browser.

### 4. Create a project

Create one project for each Storybook. The command shows a project token one
time. Copy it.

```bash
docker compose run --rm api create-project web-app my-org/web-app main
```

The arguments are: project name, GitHub repository (`owner/name`), main branch.

### 5. Send screenshots

From CI, or from your computer, set the server address and the token, then
upload a capture:

```bash
export SNAPWISE_API_URL=https://snapwise.example.com
export SNAPWISE_TOKEN=sw_...
npm run snapwise -- capture -s path/to/storybook-static -o .snapwise/capture
npm run snapwise -- upload -d .snapwise/capture --wait
```

See [Commands](../README.md#commands) in the README for all options.

## Add HTTPS

Put a web server with HTTPS in front of Snapwise. This example uses
[Caddy](https://caddyserver.com), which gets a certificate for you. It is an
example: change the domain and test it on your network.

`deploy/Caddyfile`:

```
snapwise.example.com {
    reverse_proxy api:3000
}
```

Add this service to `deploy/docker-compose.yml`:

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

Also add `caddy-data:` under `volumes:` at the end of the file. Set
`PUBLIC_URL=https://snapwise.example.com` in `deploy/.env`. You can then
remove the `ports` section of the `api` service, so Snapwise is only reachable
through Caddy.

When `PUBLIC_URL` starts with `https://`, Snapwise marks its sign-in cookies as
secure.

## Day-to-day tasks

Run these in the `deploy` folder.

| Task | Command |
| --- | --- |
| See the logs | `docker compose logs -f api worker` |
| Stop Snapwise | `docker compose stop` |
| Start Snapwise | `docker compose start` |
| Update to a new version | `git pull` then `docker compose up -d --build` (the database update runs by itself) |
| Create another project | `docker compose run --rm api create-project <name> <owner/repo> <branch>` |

`docker compose down` removes the containers but keeps your data. Do not add
`-v` unless you want to delete all data.

## Back up

Back up the database and the screenshots. Run these in the `deploy` folder:

```bash
# The database
docker compose exec -T db pg_dump -U snapwise snapwise > snapwise-database.sql

# The screenshots
docker compose run --rm -T --no-deps --entrypoint tar api czf - -C /data . > snapwise-screenshots.tgz
```

Copy both files to a safe place. Do this every day, for example with `cron`.

## Restore

To restore on a new machine, or after you deleted the data. Run these in the
`deploy` folder, with the same `deploy/.env` as before:

```bash
# 1. Start only the database
docker compose up -d db

# 2. Restore the database (wait a few seconds after step 1)
docker compose exec -T db psql -q -U snapwise -d snapwise < snapwise-database.sql

# 3. Restore the screenshots
docker compose run --rm -T --no-deps --entrypoint tar api xzf - -C /data < snapwise-screenshots.tgz

# 4. Start everything
docker compose up -d
```

## Limits of this setup

- **One machine.** The API and the worker share the screenshots volume, so
  they must run on the same machine. To run on more than one machine, use
  shared storage: S3, or a self-hosted service that works like S3, with
  `STORAGE=s3` and `S3_ENDPOINT`. If you choose a self-hosted service, check
  its licence and whether it is still maintained.
- **Old screenshots are not deleted yet.** Watch the disk space. Automatic
  clean-up is planned.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `migrate` fails with a password error | PostgreSQL keeps the password from the first start. If you changed `POSTGRES_PASSWORD` later, change it back, or delete the database volume to start again (this deletes all data) |
| The page opens but screenshots do not load | `PUBLIC_URL` must be the exact address in your browser. Snapwise uses it to make links to screenshots |
| Port 3000 is already in use | Set `SNAPWISE_PORT` in `deploy/.env` to a free port, and change `PUBLIC_URL` to match |
| The build fails while it installs packages | The machine must reach the npm registry. Behind a company proxy, pass the proxy to the build: `docker compose build --build-arg HTTPS_PROXY=http://proxy:port` |
| Sign-in fails with GitHub | The GitHub App's callback URL must be `<PUBLIC_URL>/auth/callback` |
