# syntax=docker/dockerfile:1
# Build context is the repo root (the API needs the pnpm workspace and db/migrations).

FROM node:26.6.0-alpine AS base
RUN npm install -g pnpm@11.20.0
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /app

# 1) Dependencies only, cached until the lockfile changes.
FROM base AS deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY api/package.json api/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @wowmap/api...

# 2) Compile TypeScript.
FROM deps AS build
COPY api/ api/
RUN pnpm --filter @wowmap/api build

# 3) Production-only tree: a self-contained folder with prod deps.
FROM build AS prod-deps
RUN pnpm --filter @wowmap/api deploy --prod --legacy --ignore-scripts /out

# 4) Runtime: small image, non-root, the migrations ship with the app.
FROM node:26.6.0-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps --chown=node:node /out/node_modules ./api/node_modules
COPY --from=build --chown=node:node /app/api/dist ./api/dist
COPY --from=build --chown=node:node /app/api/package.json ./api/package.json
COPY --chown=node:node db/migrations ./db/migrations
WORKDIR /app/api
RUN mkdir -p /var/lib/wowmap/annotations && chown -R node:node /var/lib/wowmap/annotations
USER node
EXPOSE 3102
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -q -O /dev/null http://127.0.0.1:3102/api/health || exit 1
CMD ["node", "--import", "./dist/telemetry/tracing.js", "dist/main.js"]
