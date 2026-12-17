import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Logger } from "pino";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { routeErrorOutcome, type RouteService } from "../../services/route.service.js";

const MAX_BODY_BYTES = 64 * 1024;

/**
 * Build Hono routes for `POST /api/route` (P1).
 *
 * The body is limited to 64 KiB (E7). A body that is not JSON is planned as `null`, which the service answers as E1.
 * Any thrown error is logged once and answered as E17 with a fresh `requestId`.
 *
 * @param service - Route service.
 * @param logger - Structured Pino logger.
 * @returns Configured Hono router.
 */
export function routeRoute(service: RouteService, logger: Logger): Hono {
  const route = new Hono();

  route.post(
    "/",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => {
        const outcome = routeErrorOutcome("payload_too_large", randomUUID());
        return c.json(outcome.body, 413);
      },
    }),
    async (c) => {
      try {
        let body: unknown = null;
        try {
          body = await c.req.json();
        } catch {
          body = null;
        }
        const outcome = await service.plan(body);
        return c.json(outcome.body as object, outcome.status as ContentfulStatusCode);
      } catch (error) {
        logger.error({ err: error, method: c.req.method, path: c.req.path }, "route request failed");
        const outcome = routeErrorOutcome("internal_error", randomUUID());
        return c.json(outcome.body, 500);
      }
    },
  );

  return route;
}
