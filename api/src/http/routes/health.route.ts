import { Hono } from "hono";
import type { HealthService } from "../../services/health.service.js";

/**
 * Builds the health check HTTP route.
 *
 * @param health - Health service that checks database connectivity.
 * @returns Hono sub-app serving `GET /`.
 */
export function healthRoute(health: HealthService): Hono {
  const route = new Hono();

  route.get("/", async (c) => {
    const report = await health.check();
    return c.json(report, report.db === "ok" ? 200 : 503);
  });

  return route;
}
