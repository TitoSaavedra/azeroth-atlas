import type { MiddlewareHandler } from "hono";
import type { Logger } from "pino";

/**
 * Logs the start and the end (status and duration) of every request.
 * Only the method and path are logged, never headers, bodies or query secrets.
 *
 * @param logger - Logger instance for request lifecycle records.
 * @returns Hono middleware handler.
 */
export function requestLog(logger: Logger): MiddlewareHandler {
  return async (c, next) => {
    const started = performance.now();
    const { method } = c.req;
    const path = new URL(c.req.url).pathname;

    logger.info({ method, path }, "request started");
    try {
      await next();
    } catch (error) {
      logger.error({ err: error, method, path }, "request failed");
      throw error;
    } finally {
      logger.info(
        { method, path, status: c.res.status, duration_ms: Math.round(performance.now() - started) },
        "request finished",
      );
    }
  };
}
