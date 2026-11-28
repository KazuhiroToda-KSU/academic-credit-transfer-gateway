# Multi-stage Dockerfile for the Gateway.
#
# Stage 1 (deps): install pnpm dependencies. Cached on package.json /
# pnpm-lock.yaml changes.
# Stage 2 (runtime): copy source code on top of stage 1 and start the Gateway
# via tsx. We don't compile to dist/ for the PoC — tsx runs TypeScript
# directly, which keeps the image simple and the source readable inside
# the container.

# Pin the Node.js release: 22.23.5 is the 22.x release with the fixes from
# the 2026-11-11 Node.js security release. Update when a newer one appears.
FROM node:22.23.5-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM node:22.23.5-slim AS runtime
WORKDIR /app
RUN corepack enable
COPY --from=deps /app/node_modules ./node_modules
COPY package.json pnpm-lock.yaml tsconfig.json ./
COPY src ./src
COPY examples ./examples
COPY scripts ./scripts

# The Gateway listens on port 8080 by default inside the container; the
# specific bind port for each service is set in its config file.
EXPOSE 8080

# docker-compose passes the config path via `command:`; here we just declare
# a sensible default so `docker run` without overrides also works.
CMD ["pnpm", "gateway", "examples/configs/univ-a.docker.json"]
