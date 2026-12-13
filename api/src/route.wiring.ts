import type pg from "pg";
import type { Logger } from "pino";
import type { AppConfig } from "./config/env.js";
import { createRouterClient, type RouterClient } from "./clients/router.client.js";
import { createHealthService, type HealthService } from "./services/health.service.js";
import type { RouteDataService } from "./services/route-data.service.js";
import type { ProfilesService } from "./services/profiles.service.js";
import { createRouteService, type RouteService } from "./services/route.service.js";

/**
 * Builds the router client at the configured router URL. `main.ts` shares the result between the route service and
 * the health service.
 *
 * @param config - Runtime configuration; its `routerUrl` is the router base URL.
 * @param fetchImpl - Fetch implementation; defaults to the global one. Tests pass a fake.
 * @returns The router client.
 */
export function createRouterFromConfig(config: Pick<AppConfig, "routerUrl">, fetchImpl?: typeof fetch): RouterClient {
  return createRouterClient({
    baseUrl: config.routerUrl,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
}

/**
 * Builds one router client at the configured URL and wires it into both the route service and the health service.
 *
 * @param deps - Dependencies.
 * @param deps.config - Runtime configuration; its `routerUrl` is the router base URL.
 * @param deps.pool - PostgreSQL connection pool the health service probes.
 * @param deps.routeData - Route-data service the health service reads the import generation from.
 * @param deps.profiles - Profiles service used to resolve the request profile.
 * @param deps.logger - Logger handed to the route service.
 * @param deps.fetch - Fetch implementation for the router client; defaults to the global one. Tests pass a fake.
 * @returns The health service and the route service the app mounts.
 */
export function createRouterServices(deps: {
  config: Pick<AppConfig, "routerUrl">;
  pool: pg.Pool;
  routeData: RouteDataService;
  profiles: ProfilesService;
  logger: Logger;
  fetch?: typeof fetch;
}): { health: HealthService; route: RouteService } {
  const router = createRouterFromConfig(deps.config, deps.fetch);
  const health = createHealthService({ pool: deps.pool, router, routeData: deps.routeData });
  const route = createRouteFromConfig({ config: deps.config, profiles: deps.profiles, logger: deps.logger, router });
  return { health, route };
}

/**
 * Wires the router client at the configured URL into the route service.
 *
 * @param deps - Dependencies.
 * @param deps.config - Runtime configuration; its `routerUrl` is the router base URL.
 * @param deps.profiles - Profiles service used to resolve the request profile.
 * @param deps.logger - Logger handed to the service.
 * @param deps.router - Router client to use; when absent one is built at `config.routerUrl`. `main.ts` passes the
 * client it also hands to the health service.
 * @param deps.fetch - Fetch implementation for the built router client; defaults to the global one. Tests pass a fake.
 * @returns The route service the app mounts.
 */
export function createRouteFromConfig(deps: {
  config: Pick<AppConfig, "routerUrl">;
  profiles: ProfilesService;
  logger: Logger;
  router?: RouterClient;
  fetch?: typeof fetch;
}): RouteService {
  const router = deps.router ?? createRouterFromConfig(deps.config, deps.fetch);
  return createRouteService({ profiles: deps.profiles, router, logger: deps.logger });
}
