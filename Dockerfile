# syntax=docker/dockerfile:1.7

FROM --platform=$BUILDPLATFORM oven/bun:1-slim AS deps
WORKDIR /app

RUN command -v git >/dev/null || (apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*)

COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production --no-progress

FROM oven/bun:1-slim AS runtime
WORKDIR /app

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json clients.json tsconfig.json ./
COPY --chown=bun:bun src ./src

RUN mkdir -p /app/cache && chown -R bun:bun /app/cache

USER bun

ENV HOST=0.0.0.0 \
    PORT=8787 \
    YT_CACHE_DIR=/app/cache \
    NODE_ENV=production

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["bun", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["bun", "run", "src/index.ts"]
