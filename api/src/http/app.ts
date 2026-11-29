import { Hono } from "hono";
import type { Logger } from "pino";
import type { HealthService } from "../services/health.service.js";
import type { MapsService } from "../services/maps.service.js";
import { healthRoute } from "./routes/health.route.js";
import { mapsRoute } from "./routes/maps.route.js";
import { requestLog } from "./middleware/request-log.js";

export interface AppServices {
  readonly health: HealthService;
  readonly maps: MapsService;
  readonly logger: Logger;
}

/** Builds the HTTP app. Routes depend on services only; no SQL in this layer. */
export function createApp(services: AppServices): Hono {
  const app = new Hono();

  app.use("/api/*", requestLog(services.logger));
  app.route("/api/health", healthRoute(services.health));
  app.route("/api/maps", mapsRoute(services.maps));

  app.onError((error, c) => {
    services.logger.error({ err: error, method: c.req.method, path: c.req.path }, "unhandled error");
    return c.json({ error: "internal_error" }, 500);
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  return app;
}
