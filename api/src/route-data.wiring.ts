import type pg from "pg";
import type { Logger } from "pino";
import { createRouteDataRepository } from "./db/route-data.repository.js";
import { createRouteDataService, type RouteDataService } from "./services/route-data.service.js";

/**
 * Wires the route-data repository and service over the shared pool.
 *
 * @param pool - The shared PostgreSQL connection pool.
 * @param logger - Logger handed to the service.
 * @returns The route-data service the app mounts.
 */
export function createRouteDataFromPool(pool: pg.Pool, logger: Logger): RouteDataService {
  return createRouteDataService({ routeData: createRouteDataRepository(pool), logger });
}
