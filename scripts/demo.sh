#!/usr/bin/env bash
# Build the example Storybook twice (baseline and with deliberate changes),
# capture both, and write a review report to .dejaview/demo/report/index.html.
set -euo pipefail
cd "$(dirname "$0")/.."

SB=examples/storybook
VIEWPORTS="${VIEWPORTS:-375x667,1280x800}"

echo "Building baseline Storybook (variant a)..."
(cd "$SB" && STORYBOOK_SW_VARIANT=a npx storybook build -o storybook-static-a --quiet >/dev/null)
echo "Building changed Storybook (variant b)..."
(cd "$SB" && STORYBOOK_SW_VARIANT=b npx storybook build -o storybook-static-b --quiet >/dev/null)

rm -rf .dejaview/demo
npx tsx packages/cli/src/index.ts capture -s "$SB/storybook-static-a" -o .dejaview/demo/base --viewports "$VIEWPORTS" --verify
npx tsx packages/cli/src/index.ts capture -s "$SB/storybook-static-b" -o .dejaview/demo/head --viewports "$VIEWPORTS" --verify
npx tsx packages/cli/src/index.ts compare-local --base .dejaview/demo/base --head .dejaview/demo/head -o .dejaview/demo/report
