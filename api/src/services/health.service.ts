import type pg from "pg";
import type { RouterClient } from "../clients/router.client.js";
import type { RouteDataService } from "./route-data.service.js";

export type DatabaseStatus = "ok" | "down";
export type RouterStatus = "ok" | "degraded" | "down";
export type RouteDataStatus = "ok" | "stale" | "missing";

/** Route-data part of the health report: both generations and how they compare. */
export interface RouteDataHealth {
  status: RouteDataStatus;
  dbGeneration: string | null;
  routerGeneration: string | null;
}

/** Body of `GET /api/health`. */
export interface HealthReport {
  status: "ok" | "degraded";
  db: DatabaseStatus;
  router: RouterStatus;
  routeData: RouteDataHealth;
}

/** Reports the health of the database, the router and the route data. */
export interface HealthService {
  /**
   * Probes the database and the router.
   *
   * @returns The report. Never rejects: every failure is a field of the report.
   */
  check(): Promise<HealthReport>;
}

/** What the router probe contributes, with failures already folded in. */
interface RouterReading {
  router: RouterStatus;
  routerGeneration: string | null;
}

/**
 * Probes the router. A rejected or missing client reads as `down`.
 *
 * @param router - Router client, when configured.
 * @returns The router status and its loaded generation.
 */
async function readRouter(router: RouterClient | undefined): Promise<RouterReading> {
  if (router === undefined) {
    return { router: "down", routerGeneration: null };
  }
  try {
    const probe = await router.health();
    return { router: probe.router, routerGeneration: probe.routeDataGeneration };
  } catch {
    return { router: "down", routerGeneration: null };
  }
}

/**
 * Reads the generation of the latest route import. A rejected or missing lookup reads as `null`.
 *
 * @param routeData - Route-data service, when configured.
 * @returns The generation, or `null`.
 */
async function readDbGeneration(routeData: RouteDataService | undefined): Promise<string | null> {
  if (routeData === undefined) {
    return null;
  }
  try {
    const latest = await routeData.latestImport();
    return latest?.generation ?? null;
  } catch {
    return null;
  }
}

/**
 * Probes the database, then reads the import generation while the router probe runs.
 *
 * @param pool - PostgreSQL connection pool to probe.
 * @param routeData - Route-data service, when configured.
 * @returns The database status and the latest import generation (`null` when the database is down).
 */
async function readDatabase(
  pool: pg.Pool,
  routeData: RouteDataService | undefined,
): Promise<{ db: DatabaseStatus; dbGeneration: string | null }> {
  try {
    await pool.query("SELECT 1");
  } catch {
    return { db: "down", dbGeneration: null };
  }
  const dbGeneration = await readDbGeneration(routeData);
  return { db: "ok", dbGeneration };
}

/**
 * Compares the two generations.
 *
 * @param dbGeneration - Generation of the latest import in Postgres, or `null`.
 * @param routerGeneration - Generation the router loaded, or `null`.
 * @returns `missing` when either is `null`, `stale` when they differ, else `ok`.
 */
function compareGenerations(dbGeneration: string | null, routerGeneration: string | null): RouteDataStatus {
  if (dbGeneration === null || routerGeneration === null) {
    return "missing";
  }
  return dbGeneration === routerGeneration ? "ok" : "stale";
}

/**
 * Builds the health service. Errors are returned as data, never thrown.
 *
 * @param deps - Dependencies.
 * @param deps.pool - PostgreSQL connection pool to probe.
 * @param deps.router - Router client; without it `router` reads `down`.
 * @param deps.routeData - Route-data service; without it `dbGeneration` reads `null`.
 * @returns Health service instance.
 */
export function createHealthService(deps: {
  pool: pg.Pool;
  router?: RouterClient;
  routeData?: RouteDataService;
}): HealthService {
  return {
    async check() {
      const [database, reading] = await Promise.all([readDatabase(deps.pool, deps.routeData), readRouter(deps.router)]);
      const status = compareGenerations(database.dbGeneration, reading.routerGeneration);
      const isHealthy = database.db === "ok" && reading.router === "ok" && status === "ok";
      return {
        status: isHealthy ? "ok" : "degraded",
        db: database.db,
        router: reading.router,
        routeData: {
          status,
          dbGeneration: database.dbGeneration,
          routerGeneration: reading.routerGeneration,
        },
      };
    },
  };
}
