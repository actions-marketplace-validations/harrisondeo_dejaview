#!/usr/bin/env bash
# The Dejaview GitHub Action (action.yml) runs this script.
# It takes screenshots of a built Storybook with the dejaview-cli image and
# uploads them. Settings come from action.yml as DEJAVIEW_* variables; the
# GITHUB_* variables come from GitHub Actions.
set -euo pipefail

fail() { echo "::error title=Dejaview::$*"; exit 1; }

workspace="${GITHUB_WORKSPACE:?This script runs inside GitHub Actions}"
workdir="${DEJAVIEW_WORKING_DIRECTORY:-.}"
storybook="${DEJAVIEW_STORYBOOK_DIR:-storybook-static}"
image="${DEJAVIEW_CLI_IMAGE:-ghcr.io/harrisondeo/dejaview-cli:latest}"
base="${DEJAVIEW_BASE_BRANCH:-main}"
shard="${DEJAVIEW_SHARD:-}"
out=".dejaview/capture"

[ -n "${DEJAVIEW_API_URL:-}" ] || fail "Set the api-url input, for example api-url: \${{ vars.DEJAVIEW_API_URL }}"
api_url="${DEJAVIEW_API_URL%/}"

cd "$workspace"
[ -f "$workdir/$storybook/index.json" ] || [ -f "$workdir/$storybook/stories.json" ] \
  || fail "No built Storybook in $workdir/$storybook. Build it in an earlier step, for example: npm run build-storybook"

# 1. Dejaview reads the git history to find the baseline commit.
if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
  echo "::notice title=Dejaview::Fetching the git history to find the baseline. Set fetch-depth: 0 on actions/checkout to skip this step."
  git fetch --quiet --no-tags --unshallow origin
fi
if ! git rev-parse --verify --quiet "refs/remotes/origin/$base" >/dev/null; then
  git fetch --quiet --no-tags origin "+refs/heads/$base:refs/remotes/origin/$base"
fi

# 2. Sign in to Dejaview. Without a token input, trade GitHub's ID token for a
# short-lived upload token: GitHub proves which repository this job runs in,
# so no secret is stored. Needs "id-token: write" in the workflow's permissions.
if [ -z "${DEJAVIEW_TOKEN:-}" ]; then
  if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
    fail "Add 'id-token: write' to the workflow's permissions, so Dejaview can check which repository this is. Or set the token input to a project token."
  fi
  json_value() { sed -n "s/.*\"$1\" *: *\"\([^\"]*\)\".*/\1/p"; }
  id_token="$(curl -sSf -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
    "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$(printf %s "$api_url" | sed 's/:/%3A/g; s#/#%2F#g')" | json_value value)" \
    || fail "Could not get an ID token from GitHub."
  [ -n "$id_token" ] || fail "GitHub returned no ID token."
  if ! answer="$(curl -sS -w '\n%{http_code}' -X POST -H 'content-type: application/json' \
    --data "{\"token\":\"$id_token\"}" "$api_url/api/ci/oidc")"; then
    fail "Could not reach Dejaview at $api_url."
  fi
  http_code="${answer##*$'\n'}"
  answer="${answer%$'\n'*}"
  if [ "$http_code" != 200 ]; then
    message="$(printf %s "$answer" | { if command -v jq >/dev/null; then jq -r '.error // empty' 2>/dev/null; else cat; fi; })"
    fail "Dejaview refused the GitHub ID token ($http_code): ${message:-$answer}"
  fi
  DEJAVIEW_TOKEN="$(printf %s "$answer" | json_value token)"
  [ -n "$DEJAVIEW_TOKEN" ] || fail "Dejaview returned no upload token."
  echo "::add-mask::$DEJAVIEW_TOKEN"
  export DEJAVIEW_TOKEN
  echo "Signed in to Dejaview as $GITHUB_REPOSITORY with GitHub's ID token."
fi

# 3. Sign in to ghcr.io, where the CLI image is.
# The login goes in a Docker config folder of its own, removed when this step
# ends, so the token is not left on the runner. Docker's "credentials are
# stored unencrypted" warning is only shown when the login fails.
if [[ "$image" == ghcr.io/* && -n "${DEJAVIEW_REGISTRY_TOKEN:-}" ]]; then
  DOCKER_CONFIG="$(mktemp -d)"
  export DOCKER_CONFIG
  trap 'rm -rf "$DOCKER_CONFIG"' EXIT
  if ! login_output="$(echo "$DEJAVIEW_REGISTRY_TOKEN" | docker login ghcr.io -u "${GITHUB_ACTOR:-dejaview}" --password-stdin 2>&1)"; then
    echo "$login_output"
    fail "Could not sign in to ghcr.io. Add 'packages: read' to the workflow's permissions."
  fi
fi

cli() { docker run --rm -v "$workspace:/work" -w "/work/$workdir" "$@"; }
shard_args=()
[ -n "$shard" ] && shard_args=(--shard "$shard")
read -r -a capture_args <<< "${DEJAVIEW_CAPTURE_ARGS:-}"

# 4. Screenshots. As this user, so the files belong to the runner.
echo "::group::Take screenshots"
cli --user "$(id -u):$(id -g)" "$image" capture -s "$storybook" -o "$out" \
  --viewports "${DEJAVIEW_VIEWPORTS:-1280x800}" "${shard_args[@]}" "${capture_args[@]}"
echo "::endgroup::"

# 5. Upload. Pull requests use the PR's own commit and branch; GitHub checks
# out a merge commit, from which the CLI finds the newest baseline on $base.
upload_args=(--base-branch "$base" --build-key "${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}")
[ -n "$shard" ] && upload_args+=(--shard "$shard")
[ "${DEJAVIEW_HOST_STORYBOOK:-false}" = "true" ] && upload_args+=(--storybook-dir "$storybook")
if [ -n "${DEJAVIEW_PR_NUMBER:-}" ]; then
  upload_args+=(--commit "$DEJAVIEW_PR_HEAD_SHA" --branch "${GITHUB_HEAD_REF:-pr-$DEJAVIEW_PR_NUMBER}" --pr "$DEJAVIEW_PR_NUMBER")
  if [ "${DEJAVIEW_FAIL_ON_CHANGES:-true}" = "true" ]; then upload_args+=(--fail-on-changes); else upload_args+=(--wait); fi
else
  upload_args+=(--commit "${GITHUB_SHA:?}" --branch "${GITHUB_REF_NAME:?}" --wait)
fi

log="$(mktemp)"
set +e
# The SNAPWISE_ names are for CLI images from before the rename.
export SNAPWISE_API_URL="$DEJAVIEW_API_URL" SNAPWISE_TOKEN="$DEJAVIEW_TOKEN"
cli -e DEJAVIEW_API_URL -e DEJAVIEW_TOKEN -e SNAPWISE_API_URL -e SNAPWISE_TOKEN -e GITHUB_ACTIONS "$image" upload -d "$out" "${upload_args[@]}" 2>&1 | tee "$log"
code=${PIPESTATUS[0]}
set -e

# 6. Outputs and a summary on the run's page.
review_url="$(grep -o 'Review: [^ ]*' "$log" | head -1 | cut -d' ' -f2 || true)"
storybook_url="$(grep -o '^Storybook: [^ ]*' "$log" | head -1 | cut -d' ' -f2 || true)"
result="$(grep -E '^Build #[0-9]+: ' "$log" | tail -1 | sed -E 's/^Build #[0-9]+: //' || true)"
status="${result%% *}"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  { echo "review-url=$review_url"; echo "status=$status"; echo "storybook-url=$storybook_url"; } >> "$GITHUB_OUTPUT"
fi
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Dejaview visual tests"
    echo
    if [ "$code" = 0 ]; then echo "✅ ${result:-Uploaded}"; else echo "❌ ${result:-Failed. See the step log.}"; fi
    [ -n "$review_url" ] && { echo; echo "[Open the review]($review_url)"; }
    [ -n "$storybook_url" ] && { echo; echo "[Open this build's Storybook]($storybook_url)"; }
    [ "$code" != 0 ] && [ "$status" = "changes" ] && { echo; echo "Approve the changes in Dejaview, then click **Re-run jobs**."; }
    true
  } >> "$GITHUB_STEP_SUMMARY"
fi
exit "$code"
