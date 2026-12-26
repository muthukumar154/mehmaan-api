# syntax=docker/dockerfile:1.7
#
# mehmaan-api: NestJS API, with the outbox and knowledge-ingestion workers in
# the same process.
#
#   docker build -t mehmaan-api .
#   docker run --env-file .env -p 3000:3000 -v mehmaan-uploads:/data/uploads mehmaan-api
#
# Targets:
#   runtime (default)  the API: compiled output and production packages only
#   build              full toolchain and sources, for one-off scripts such as
#                      `pnpm kb:apply-schema` (see docker-compose.yml, profile "tools")

ARG NODE_VERSION=24-bookworm-slim

FROM node:${NODE_VERSION} AS base
# Slow registries: generous timeouts and retries (pnpm also checks every
# package's metadata against its supply-chain policy).
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true \
    npm_config_fetch_timeout=300000 \
    npm_config_fetch_retries=5
# OpenSSL for the Prisma query engines; CA roots for Atlas, Supabase and Meta.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@11.9.0
WORKDIR /app

# ── Build: install everything, generate both Prisma clients, compile ──────
FROM base AS build
# The eval suite's in-memory Mongo is never used in an image; skip its download.
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY . .
# Generated inside Linux, so the clients carry the Linux query engine.
RUN pnpm db:generate && pnpm build

# ── Production dependencies only (pruned locally, no second download) ────
FROM build AS prod-deps
RUN pnpm prune --prod

# ── Runtime ───────────────────────────────────────────────────────────────
FROM base AS runtime
# The version being deployed, e.g. --build-arg APP_RELEASE=production-v1.4.0:
# Langfuse traces carry it, so a release can be compared with the one before.
ARG APP_RELEASE
ENV APP_RELEASE=$APP_RELEASE
ENV NODE_ENV=production \
    PORT=3000 \
    UPLOAD_DIR=/data/uploads
COPY --from=prod-deps /app/node_modules ./node_modules
# dist includes the generated Prisma clients (nest-cli.json copies them).
COPY --from=build /app/dist ./dist
COPY package.json ./
# Uploaded catalogue files and knowledge-base documents live here: mount a
# volume, or they are lost when the container is replaced.
RUN mkdir -p /data/uploads && chown -R node:node /data
VOLUME ["/data/uploads"]
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
