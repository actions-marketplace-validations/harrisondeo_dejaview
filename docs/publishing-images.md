# Build and publish the images

Do this on your laptop. It builds the Dejaview images and pushes them to
GitHub Container Registry (ghcr.io). Your server then pulls them.

[Back to the README](../README.md) · Next: [Deploy Dejaview](self-hosting.md)

## The images

| Image | What it is |
| --- | --- |
| `ghcr.io/harrisondeo/dejaview` | The server, worker and review app. Runs on your server |
| `ghcr.io/harrisondeo/dejaview-cli` | The `dejaview` command with Chromium. Runs in CI |

## What you need

- Docker Desktop (or Docker Engine), running. Or Podman: on macOS and Windows,
  run `podman machine start` first. On Linux, install `qemu-user-static` to
  build for ARM on an Intel/AMD computer.
- This repository on your laptop: `git clone https://github.com/harrisondeo/dejaview.git`
- A GitHub personal access token (classic) with the scopes `write:packages` and `read:packages`.
  Create it at **GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic)**.

## Steps

1. Sign in to ghcr.io. You do this one time:

   ```bash
   echo "<your token>" | docker login ghcr.io -u <your GitHub user> --password-stdin
   ```

   With Podman, run `podman login` in the same way.

2. In the repository folder, get the newest code and run the script:

   ```bash
   git pull
   scripts/publish-images.sh
   ```

   The script uses Docker if it is running, else Podman. It builds both images for Intel/AMD and ARM servers, then pushes
   them. The first run takes some minutes.

3. Check the result on GitHub: **your profile → Packages**. You see
   `dejaview` and `dejaview-cli`.

Each image gets two tags:

- `latest`: the newest build.
- `sha-<commit>`, for example `sha-1a2b3c4`: a fixed version. Use it to pin a version.

## The packages are private

New packages on GitHub are private. Your server and your CI must sign in to
ghcr.io before they can pull the images:

- **Portainer:** add ghcr.io as a registry. See [Deploy Dejaview](self-hosting.md#1-add-ghcrio-to-portainer).
- **A server without Portainer:** run the `docker login` command from step 1 on the server, with a token that has `read:packages`.
- **GitHub Actions:** use the [Dejaview GitHub Action](github-action.md).

To skip this, you can make the packages public: **Package → Package settings → Change visibility**.
The repository can stay private. The images hold only built, minified
JavaScript, not the source code. Minified code is hard to read, but not secret.

## Publish a new version

After you change the code, run step 2 again. Then update Dejaview on your
server. See [Update Dejaview](self-hosting.md#update-dejaview).

## Publish automatically with GitHub Actions

The workflow `.github/workflows/publish-images.yml` runs the same script on
every push to `main`, and when you start it by hand under
**Actions → Publish images → Run workflow**. Changes to only `site/` or the
docs do not start it. It signs in with the built-in `GITHUB_TOKEN`, so you add
no secrets.

If you pushed the packages from your laptop before, give this repository
write access to each one first: **Package → Package settings → Manage Actions
access → Add repository → dejaview → Write**.

## Options

| Setting | Default | What it does |
| --- | --- | --- |
| `GHCR_OWNER` | `harrisondeo` | The GitHub user or organisation that owns the images |
| `ENGINE` | Docker if it is running, else Podman | `docker` or `podman`, to choose one |
| `PLATFORMS` | `linux/amd64,linux/arm64` | The platforms to build |
| `EXTRA_BUILD_ARGS` | — | Extra build options, for example `--build-arg HTTPS_PROXY=http://proxy:3128` |

Example: `GHCR_OWNER=my-org scripts/publish-images.sh`

To build the images on your laptop without pushing them:

```bash
scripts/publish-images.sh --no-push
```
