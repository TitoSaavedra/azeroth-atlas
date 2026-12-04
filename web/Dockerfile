# syntax=docker/dockerfile:1
# Build context is the repo root (pnpm workspace). The runtime image is Caddy only.

FROM node:26.6.0-alpine AS base
RUN npm install -g pnpm@11.20.0
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /app

# 1) Dependencies only, cached until the lockfile changes.
FROM base AS deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY api/package.json api/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile --filter @wowmap/web...

# 2) Production build (Vite chunks MapLibre GL and the telemetry SDK apart).
FROM deps AS build
ARG GIT_COMMIT=unknown
ARG GIT_BRANCH=unknown
ENV GIT_COMMIT=$GIT_COMMIT
ENV GIT_BRANCH=$GIT_BRANCH
COPY web/ web/
RUN pnpm --filter @wowmap/web build

# 3) Runtime: Caddy with the static build only, no Node in the final image.
FROM caddy:2-alpine AS runtime
COPY web/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/web/dist /srv/web
EXPOSE 3100
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
  CMD wget -q -O /dev/null http://127.0.0.1:3100/ || exit 1
