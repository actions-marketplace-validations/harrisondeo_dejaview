#!/usr/bin/env bash
# Build the Dejaview images and publish them to GitHub Container Registry
# (ghcr.io). Run it on your own computer. Works with Docker or Podman.
#
#   scripts/publish-images.sh              build for amd64 and arm64, then push
#   scripts/publish-images.sh --no-push    build for this computer only, keep locally
#
# Settings (environment variables):
#   GHCR_OWNER   GitHub user or organisation that owns the images (default: harrisondeo)
#   ENGINE       docker or podman (default: Docker if it is running, else Podman)
#   PLATFORMS    platforms to build when pushing (default: linux/amd64,linux/arm64)
#   EXTRA_BUILD_ARGS  extra options for the build, for example a proxy:
#                "--build-arg HTTPS_PROXY=http://proxy.example.com:3128"
#
# Before you push, sign in to ghcr.io one time (see docs/self-hosting.md):
#   echo "$GITHUB_TOKEN" | docker login ghcr.io -u <your GitHub user> --password-stdin
# With Podman, use "podman login" in the same way.
set -euo pipefail
cd "$(dirname "$0")/.."

OWNER="${GHCR_OWNER:-harrisondeo}"
OWNER="$(echo "$OWNER" | tr '[:upper:]' '[:lower:]')"
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"
PUSH=1
[ "${1:-}" = "--no-push" ] && PUSH=0
# shellcheck disable=SC2206
EXTRA=(${EXTRA_BUILD_ARGS:-})
# Note: "${EXTRA[@]+...}" below keeps an empty list working on macOS's Bash 3.2.

# Choose Docker or Podman. A "docker" command that is really Podman
# (the podman-docker package) counts as Podman.
is_podman() { "$1" --version 2>/dev/null | grep -qi podman; }
if [ -n "${ENGINE:-}" ]; then
  case "$ENGINE" in docker|podman) ;; *) echo "ENGINE must be docker or podman." >&2; exit 1 ;; esac
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  if is_podman docker; then ENGINE=podman; else ENGINE=docker; fi
elif command -v podman >/dev/null 2>&1; then
  ENGINE=podman
else
  echo "Docker or Podman is needed. Install one of them, then try again." >&2
  exit 1
fi
if ! "$ENGINE" info >/dev/null 2>&1; then
  if [ "$ENGINE" = podman ]; then
    echo "Podman is not ready. On macOS or Windows, run \"podman machine start\", then try again." >&2
  else
    echo "Docker is not running. Start Docker, then try again." >&2
  fi
  exit 1
fi
echo "Using $ENGINE."

if ! git diff --quiet HEAD -- 2>/dev/null; then
  echo "Note: you have uncommitted changes. They are included in the images," >&2
  echo "but the image tag only shows the last commit." >&2
fi
SHA="$(git rev-parse --short HEAD)"

# Two images:
#   dejaview      the server, worker and review app   (Dockerfile)
#   dejaview-cli  the screenshot tool with Chromium   (cli.Dockerfile)
IMAGES=("dejaview:Dockerfile" "dejaview-cli:cli.Dockerfile")

LABELS=(--label "org.opencontainers.image.source=https://github.com/$OWNER/dejaview"
        --label "org.opencontainers.image.revision=$(git rev-parse HEAD)")

if [ "$PUSH" = 1 ] && [ "$ENGINE" = podman ]; then
  # Podman builds each platform into one manifest list, then pushes it.
  # Building for another CPU type needs QEMU (on Linux: qemu-user-static).
  for entry in "${IMAGES[@]}"; do
    name="${entry%%:*}"; file="${entry#*:}"
    repo="ghcr.io/$OWNER/$name"
    list="localhost/dejaview-publish-$name"
    echo "Building and pushing $repo ($PLATFORMS)..."
    if podman manifest exists "$list"; then podman manifest rm "$list" >/dev/null; fi
    podman build --platform "$PLATFORMS" --manifest "$list" \
      -f "$file" \
      "${LABELS[@]}" \
      ${EXTRA[@]+"${EXTRA[@]}"} .
    for tag in latest "sha-$SHA"; do
      podman manifest push --all "$list" "docker://$repo:$tag"
    done
    podman manifest rm "$list" >/dev/null
  done
  echo
  echo "Published:"
  for entry in "${IMAGES[@]}"; do echo "  ghcr.io/$OWNER/${entry%%:*}:latest  and  :sha-$SHA"; done
  echo
  echo "New packages are private. Servers and CI must sign in to ghcr.io to pull them."
elif [ "$PUSH" = 1 ]; then
  # Building for more than one platform needs a "docker-container" builder.
  if ! docker buildx inspect dejaview-builder >/dev/null 2>&1; then
    docker buildx create --name dejaview-builder --driver docker-container >/dev/null
  fi
  for entry in "${IMAGES[@]}"; do
    name="${entry%%:*}"; file="${entry#*:}"
    repo="ghcr.io/$OWNER/$name"
    echo "Building and pushing $repo ($PLATFORMS)..."
    docker buildx build --builder dejaview-builder \
      --platform "$PLATFORMS" \
      -f "$file" \
      -t "$repo:latest" -t "$repo:sha-$SHA" \
      "${LABELS[@]}" \
      ${EXTRA[@]+"${EXTRA[@]}"} --push .
  done
  echo
  echo "Published:"
  for entry in "${IMAGES[@]}"; do echo "  ghcr.io/$OWNER/${entry%%:*}:latest  and  :sha-$SHA"; done
  echo
  echo "New packages are private. Servers and CI must sign in to ghcr.io to pull them."
else
  for entry in "${IMAGES[@]}"; do
    name="${entry%%:*}"; file="${entry#*:}"
    repo="ghcr.io/$OWNER/$name"
    echo "Building $repo for this computer..."
    "$ENGINE" build ${EXTRA[@]+"${EXTRA[@]}"} -f "$file" -t "$repo:latest" -t "$repo:sha-$SHA" .
  done
  echo
  echo "Built locally (not pushed):"
  for entry in "${IMAGES[@]}"; do echo "  ghcr.io/$OWNER/${entry%%:*}:latest"; done
fi
