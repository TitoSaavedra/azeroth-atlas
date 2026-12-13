/**
 * Composition root: wires config, DB, repositories, services and HTTP together,
 * applies the migrations, then starts listening. Telemetry is loaded beforehand
 * via `node --import ./dist/telemetry/tracing.js`.
 */
import { serve } from "@hono/node-server";
import type pg from "pg";
import type { Logger } from "pino";
import { loadConfig } from "./config/env.js";
import { createLogger } from "./logging/logger.js";
import { createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { createAnnotationsRepository } from "./db/annotations.repository.js";
import { createMapsRepository } from "./db/maps.repository.js";
import { createProfilesRepository } from "./db/profiles.repository.js";
import { createRouteDataRepository } from "./db/route-data.repository.js";
import { createRouteDataFromPool } from "./route-data.wiring.js";
import { createLayersRepo } from "./repositories/layers.repo.js";
import { createSearchRepo } from "./repositories/search.repo.js";
import { createAnnotationsService } from "./services/annotations.service.js";
import { createHealthService } from "./services/health.service.js";
import { createLayersService } from "./services/layers.service.js";
import { createMapsService } from "./services/maps.service.js";
import { createProfilesService } from "./services/profiles.service.js";
import { createSearchService } from "./services/search.service.js";
import { createRouteFromConfig } from "./route.wiring.js";
import { createApp } from "./http/app.js";

const MIGRATION_ATTEMPTS = 10;
const MIGRATION_RETRY_MS = 2_000;

/**
 * Runs database migrations with fixed-interval retries until Postgres accepts connections.
 *
 * @param pool - PostgreSQL connection pool.
 * @param logger - Logger for retry warnings.
 */
async function migrateWithRetry(pool: pg.Pool, logger: Logger): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runMigrations(pool, logger);
      return;
    } catch (error) {
      if (attempt >= MIGRATION_ATTEMPTS) {
        throw error;
      }
      logger.warn({ err: error, attempt }, "migrations failed, retrying");
      await new Promise((resolve) => setTimeout(resolve, MIGRATION_RETRY_MS));
    }
  }
}

/**
 * Bootstraps configuration, migrations, HTTP routes and graceful shutdown handlers.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const pool = createPool(config.databaseUrl);

  logger.info({ port: config.port }, "starting api");
  await migrateWithRetry(pool, logger);

  const profiles = createProfilesService({
    profiles: createProfilesRepository(pool),
    routeData: createRouteDataRepository(pool),
    logger,
  });

  const app = createApp({
    logger,
    health: createHealthService(pool),
    maps: createMapsService(createMapsRepository(pool)),
    annotations: createAnnotationsService({
      repository: createAnnotationsRepository(pool, logger),
      annotationsDir: config.annotationsDir,
      logger,
    }),
    layers: createLayersService(createLayersRepo(pool), logger),
    search: createSearchService(createSearchRepo(pool), logger),
    routeData: createRouteDataFromPool(pool, logger),
    profiles,
    route: createRouteFromConfig({ config, profiles, logger }),
  });

  const server = serve({ fetch: app.fetch, port: config.port, hostname: "0.0.0.0" }, (info) => {
    logger.info({ port: info.port }, "api listening");
  });

  const shutdown = (signal: string): void => {
    logger.info({ signal }, "shutting down");
    server.close(() => {
      pool
        .end()
        .catch((error: unknown) => {
          logger.error({ err: error }, "pool shutdown failed");
        })
        .finally(() => {
          process.exit(0);
        });
    });
  };
  process.once("SIGTERM", () => {
    shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    shutdown("SIGINT");
  });
}

main().catch((error: unknown) => {
  // Logger may not exist if config failed, so fall back to stderr JSON.
  process.stderr.write(
    JSON.stringify({
      level: "fatal",
      msg: "api failed to start",
      err: String(error),
      stack: error instanceof Error ? error.stack : undefined,
    }) + "\n",
  );
  process.exit(1);
});
