# syntax=docker/dockerfile:1
# Web app image: builds apps/web with pnpm (node stage), then serves apps/web/dist with Caddy.
# Build context is the repo root (the pnpm workspace needs apps/web and packages/*). Config: docker/web/Caddyfile.

FROM node:26.6.0-alpine AS base
RUN npm install -g pnpm@11.20.0
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /app

# 1) Dependencies only, cached until the lockfile or a manifest changes.
FROM base AS deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY packages/ packages/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @wowmap/web...

# 2) Compile the app (Vite build, dist with the manifest in .vite/manifest.json).
FROM deps AS build
COPY tsconfig.base.json ./
COPY apps/web/ apps/web/
COPY packages/ packages/
COPY scripts/build-ui-atlases.mjs scripts/build-ui-atlases.mjs
ARG GIT_COMMIT=unknown
ARG GIT_BRANCH=unknown
ENV GIT_COMMIT=$GIT_COMMIT
ENV GIT_BRANCH=$GIT_BRANCH
RUN pnpm --filter @wowmap/web build

# 3) Runtime: Caddy serves the static build; the tile volume and the API are mounted or proxied by compose.
FROM caddy:2.10-alpine AS runtime
COPY docker/web/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv/app
EXPOSE 3100/tcp
EXPOSE 3100/udp
