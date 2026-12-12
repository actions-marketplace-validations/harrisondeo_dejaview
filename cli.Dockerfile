# Snapwise screenshot tool (the `snapwise` command), with Chromium.
# Built on the official Playwright image, so every screenshot is drawn by the
# same browser and fonts. Use this image in CI.
#
# Build:  docker build -f cli.Dockerfile -t snapwise-cli .
# Run:    docker run --rm -v "$PWD:/work" snapwise-cli capture -s storybook-static -o .snapwise/capture
FROM mcr.microsoft.com/playwright:v1.63.0-noble

WORKDIR /app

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

# Let git read repositories mounted from the host, whoever owns them.
RUN git config --system --add safe.directory '*'

WORKDIR /work
ENTRYPOINT ["/app/node_modules/.bin/tsx", "/app/packages/cli/src/index.ts"]
CMD ["--help"]
