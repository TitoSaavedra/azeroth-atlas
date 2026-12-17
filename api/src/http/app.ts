import { Hono } from "hono";
import type { Logger } from "pino";
import type { AnnotationsService } from "../services/annotations.service.js";
import type { HealthService } from "../services/health.service.js";
import type { LayersService } from "../services/layers.service.js";
import type { MapsService } from "../services/maps.service.js";
import type { ProfilesService } from "../services/profiles.service.js";
import type { RouteDataService } from "../services/route-data.service.js";
import type { RouteService } from "../services/route.service.js";
import type { SearchService } from "../services/search.service.js";
import { annotationsRoute } from "./routes/annotations.route.js";
import { healthRoute } from "./routes/health.route.js";
import { layersRoute } from "./routes/layers.route.js";
import { mapsRoute } from "./routes/maps.route.js";
import { profilesRoute } from "./routes/profiles.route.js";
import { routeDataRoute } from "./routes/route-data.route.js";
import { routeRoute } from "./routes/route.route.js";
import { searchRoute } from "./routes/search.route.js";
import { requestLog } from "./middleware/request-log.js";

/** Service dependencies injected into the HTTP application. */
export interface AppServices {
  readonly health: HealthService;
  readonly maps: MapsService;
  readonly annotations: AnnotationsService;
  readonly layers?: LayersService;
  readonly search?: SearchService;
  readonly routeData?: RouteDataService;
  readonly profiles?: ProfilesService;
  readonly route?: RouteService;
  readonly logger: Logger;
}

/**
 * Build the HTTP application. Routes depend on services only; no SQL in this layer.
 *
 * @param services - Application services and structured logger.
 * @returns Configured Hono application.
 */
export function createApp(services: AppServices): Hono {
  const app = new Hono();

  app.use("/api/*", requestLog(services.logger));
  app.route("/api/health", healthRoute(services.health));
  app.route("/api/maps", mapsRoute(services.maps));
  app.route("/api/annotations", annotationsRoute(services.annotations, services.logger));
  if (services.layers) {
    app.route("/api/layers", layersRoute(services.layers));
  }
  if (services.search) {
    app.route("/api/search", searchRoute(services.search, services.logger));
  }

  if (services.routeData) {
    app.route("/api/route-data", routeDataRoute(services.routeData, services.logger));
  }

  if (services.profiles) {
    app.route("/api/profiles", profilesRoute(services.profiles, services.logger));
  }

  if (services.route) {
    app.route("/api/route", routeRoute(services.route, services.logger));
  }

  app.onError((error, c) => {
    services.logger.error({ err: error, method: c.req.method, path: c.req.path }, "unhandled error");
    return c.json({ error: "internal_error" }, 500);
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  return app;
}
