# Dejaview server image: the API, the background worker and the review app.
# Build:  docker build -t dejaview .
# Run:    see deploy/compose.self-hosted-s3.yml and docs/self-hosting.md

# 1. Build the review app and bundle the server into one minified JavaScript
#    file. Only the built files go into the image, not the source code.
FROM node:22-bookworm-slim AS build
WORKDIR /src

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

# The server finds the migrations at ../../drizzle and the review app at
# ../../web/dist, so keep that layout in /out.
RUN npx esbuild packages/server/src/main.ts --bundle --minify --platform=node --format=esm --target=node22 \
      --outfile=/out/lib/server/main.mjs \
      --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
 && cp -r packages/server/drizzle /out/drizzle \
 && mkdir -p /out/web \
 && cp -r packages/web/dist /out/web/dist

# 2. The image: Node.js and the built files.
FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /out /app
# Amazon RDS CA certificates, for DATABASE_URL with
# sslmode=verify-full&sslrootcert=/app/certs/aws-rds-global-bundle.pem
COPY deploy/certs/aws-rds-global-bundle.pem /app/certs/aws-rds-global-bundle.pem

# `dejaview-server <command>` in a container console, for example in Portainer:
#   dejaview-server create-project web-app my-org/web-app main
RUN printf '#!/bin/sh\nexec node /app/lib/server/main.mjs "$@"\n' > /usr/local/bin/dejaview-server \
    && chmod +x /usr/local/bin/dejaview-server \
    && ln -s dejaview-server /usr/local/bin/snapwise-server  # the old name still works

# Screenshots are stored here when STORAGE=fs. Mount a volume on it.
RUN mkdir -p /data && chown node:node /data
USER node

ENV NODE_ENV=production \
    PORT=3000 \
    STORAGE=fs \
    FS_STORAGE_DIR=/data

EXPOSE 3000
ENTRYPOINT ["node", "/app/lib/server/main.mjs"]
CMD ["api"]
