# Dejaview screenshot tool (the `dejaview` command), with Chromium.
# Every screenshot is drawn by the same browser and fonts. Use this image in CI.
#
# Build:  docker build -f cli.Dockerfile -t dejaview-cli .
# Run:    docker run --rm -v "$PWD:/work" dejaview-cli capture -s storybook-static -o .dejaview/capture

# 1. Bundle the CLI into one minified JavaScript file, so the image needs no
#    TypeScript tools, no source code and almost no node_modules.
FROM node:26-bookworm-slim AS build
WORKDIR /src

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/theme/package.json packages/theme/
COPY examples/storybook/package.json examples/storybook/
RUN npm ci --no-audit --no-fund -w packages/core -w packages/theme -w packages/cli --include-workspace-root

COPY tsconfig.json ./
COPY packages/core packages/core
COPY packages/theme packages/theme
COPY packages/cli packages/cli

# playwright-core stays outside the bundle: it loads its own files at run time.
# axe-core's script is read from disk and put into each story's page.
RUN npx esbuild packages/cli/src/index.ts --bundle --minify --platform=node --format=esm --target=node22 \
      --external:playwright-core --outfile=/out/dejaview.mjs \
      --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
 && cp packages/theme/src/theme.css /out/theme.css \
 && mkdir -p /out/node_modules \
 && cp -r node_modules/playwright-core /out/node_modules/ \
 && mkdir -p /out/node_modules/axe-core \
 && cp node_modules/axe-core/package.json node_modules/axe-core/axe.min.js /out/node_modules/axe-core/

# 2. The image: Ubuntu 24.04 with Node.js, git, and only Chromium's headless
#    shell (the browser Playwright uses for screenshots) and its fonts.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /out /app

# libatomic1: Node.js 26 needs it, and the Ubuntu base image lacks it.
# git: `dejaview upload` reads the history to find the baseline. It may read
# repositories mounted from the host, whoever owns them.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates libatomic1 \
 && node /app/node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /tmp/* /root/.cache \
 && chmod -R a+rX /ms-playwright \
 && git config --system --add safe.directory '*'

WORKDIR /work
ENTRYPOINT ["node", "/app/dejaview.mjs"]
CMD ["--help"]
