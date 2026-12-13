import type { Logger } from "pino";
import type { AppConfig } from "./config/env.js";
import { createRouterClient } from "./clients/router.client.js";
import type { ProfilesService } from "./services/profiles.service.js";
import { createRouteService, type RouteService } from "./services/route.service.js";

/**
 * Wires the router client at the configured URL into the route service.
 *
 * @param deps - Dependencies.
 * @param deps.config - Runtime configuration; its `routerUrl` is the router base URL.
 * @param deps.profiles - Profiles service used to resolve the request profile.
 * @param deps.logger - Logger handed to the service.
 * @param deps.fetch - Fetch implementation for the router client; defaults to the global one. Tests pass a fake.
 * @returns The route service the app mounts.
 */
export function createRouteFromConfig(deps: {
  config: Pick<AppConfig, "routerUrl">;
  profiles: ProfilesService;
  logger: Logger;
  fetch?: typeof fetch;
}): RouteService {
  const router = createRouterClient({
    baseUrl: deps.config.routerUrl,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  return createRouteService({ profiles: deps.profiles, router, logger: deps.logger });
}
