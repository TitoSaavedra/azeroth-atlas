import { Hono } from "hono";
import type { HealthService } from "../../services/health.service.js";

/**
 * Builds the health check HTTP route.
 *
 * @param health - Health service that checks the database, the router and the route data.
 * @returns Hono sub-app serving `GET /`: 503 only when the database is down, otherwise 200 with the report
 * (a router outage or missing route data changes the body, not the status code).
 */
export function healthRoute(health: HealthService): Hono {
  const route = new Hono();

  route.get("/", async (c) => {
    const report = await health.check();
    return c.json(report, report.db === "ok" ? 200 : 503);
  });

  return route;
}
