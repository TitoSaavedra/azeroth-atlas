import { Hono } from "hono";
import type { Logger } from "pino";
import { InvalidSearchQueryError, type SearchService } from "../../services/search.service.js";

/**
 * Parse the optional `limit` query string parameter as a base-10 integer.
 *
 * @param rawLimit - Raw `limit` query parameter from the request URL.
 * @returns Parsed integer limit, or `undefined` when omitted.
 * @throws InvalidSearchQueryError with `invalid_limit` when non-empty and not an unsigned integer string.
 */
function parseLimitParam(rawLimit: string | undefined): number | undefined {
  if (rawLimit === undefined || rawLimit === "") {
    return undefined;
  }
  if (!/^\d+$/.test(rawLimit)) {
    throw new InvalidSearchQueryError("invalid_limit", `Invalid search limit: ${rawLimit}`);
  }
  return Number(rawLimit);
}

/**
 * Build Hono routes for `GET /api/search`.
 *
 * @param search - Search business service.
 * @param logger - Structured Pino logger.
 * @returns Configured Hono router.
 */
export function searchRoute(search: SearchService, logger: Logger): Hono {
  const route = new Hono();

  route.get("/", async (c) => {
    const query = c.req.query("q");
    const lang = c.req.query("lang");
    const rawLimit = c.req.query("limit");
    const traceparent = c.req.header("traceparent");

    try {
      const limit = parseLimitParam(rawLimit);
      const response = await search.search({ query, lang, limit, traceparent });
      return c.json(response, 200);
    } catch (error) {
      if (error instanceof InvalidSearchQueryError) {
        logger.warn(
          {
            code: error.code,
            ...(traceparent === undefined ? {} : { traceparent }),
          },
          "invalid search query",
        );
        return c.json({ error: error.code }, 400);
      }
      throw error;
    }
  });

  return route;
}
