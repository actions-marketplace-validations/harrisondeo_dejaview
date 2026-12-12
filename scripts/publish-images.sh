#!/usr/bin/env bash
# Build the Snapwise Docker images and publish them to GitHub Container
# Registry (ghcr.io). Run it on your own computer.
#
#   scripts/publish-images.sh              build for amd64 and arm64, then push
#   scripts/publish-images.sh --no-push    build for this computer only, keep locally
#
# Settings (environment variables):
#   GHCR_OWNER   GitHub user or organisation that owns the images (default: harrisondeo)
#   PLATFORMS    platforms to build when pushing (default: linux/amd64,linux/arm64)
#   EXTRA_BUILD_ARGS  extra options for docker build, for example a proxy:
#                "--build-arg HTTPS_PROXY=http://proxy.example.com:3128"
#
# Before you push, sign in to ghcr.io one time (see docs/self-hosting.md):
#   echo "$GITHUB_TOKEN" | docker login ghcr.io -u <your GitHub user> --password-stdin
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

if ! docker info >/dev/null 2>&1; then
  echo "Docker is not running. Start Docker, then try again." >&2
  exit 1
fi

if ! git diff --quiet HEAD -- 2>/dev/null; then
  echo "Note: you have uncommitted changes. They are included in the images," >&2
  echo "but the image tag only shows the last commit." >&2
fi
SHA="$(git rev-parse --short HEAD)"

# Two images:
#   snapwise      the server, worker and review app   (Dockerfile)
#   snapwise-cli  the screenshot tool with Chromium   (cli.Dockerfile)
IMAGES=("snapwise:Dockerfile" "snapwise-cli:cli.Dockerfile")

if [ "$PUSH" = 1 ]; then
  # Building for more than one platform needs a "docker-container" builder.
  if ! docker buildx inspect snapwise-builder >/dev/null 2>&1; then
    docker buildx create --name snapwise-builder --driver docker-container >/dev/null
  fi
  for entry in "${IMAGES[@]}"; do
    name="${entry%%:*}"; file="${entry#*:}"
    repo="ghcr.io/$OWNER/$name"
    echo "Building and pushing $repo ($PLATFORMS)..."
    docker buildx build --builder snapwise-builder \
      --platform "$PLATFORMS" \
      -f "$file" \
      -t "$repo:latest" -t "$repo:sha-$SHA" \
      --label "org.opencontainers.image.source=https://github.com/$OWNER/pixelproof" \
      --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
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
    docker build ${EXTRA[@]+"${EXTRA[@]}"} -f "$file" -t "$repo:latest" -t "$repo:sha-$SHA" .
  done
  echo
  echo "Built locally (not pushed):"
  for entry in "${IMAGES[@]}"; do echo "  ghcr.io/$OWNER/${entry%%:*}:latest"; done
fi
