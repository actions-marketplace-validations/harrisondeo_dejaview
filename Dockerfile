# Snapwise server image: the API, the background worker and the review app.
# Build:  docker build -t snapwise .
# Run:    see deploy/docker-compose.yml and docs/self-hosting.md
FROM node:22-bookworm-slim

WORKDIR /app

# Install packages first, so this layer is reused when only source code changes.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/theme/package.json packages/theme/
COPY examples/storybook/package.json examples/storybook/
RUN npm ci --no-audit --no-fund \
    -w packages/core -w packages/theme -w packages/server -w packages/web \
    --include-workspace-root

COPY tsconfig.json ./
COPY packages/core packages/core
COPY packages/theme packages/theme
COPY packages/server packages/server
COPY packages/web packages/web
RUN npm run web:build

# Screenshots are stored here when STORAGE=fs. Mount a volume on it.
RUN mkdir -p /data && chown node:node /data
USER node

ENV NODE_ENV=production \
    PORT=3000 \
    STORAGE=fs \
    FS_STORAGE_DIR=/data

EXPOSE 3000
ENTRYPOINT ["/app/node_modules/.bin/tsx", "/app/packages/server/src/main.ts"]
CMD ["api"]
