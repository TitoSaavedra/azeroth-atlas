import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import {
  RouterTimeoutError,
  RouterUnavailableError,
  type RouterClient,
  type RouterReply,
} from "../clients/router.client.js";
import { errorBody, type ErrorDetail } from "../http/error-body.js";
import { ProfileNotFoundError, ProfileValidationError, type ProfilesService } from "./profiles.service.js";
import { validateRouteRequest } from "./route-validation.js";

/** Fixed English message per error code, shared with the router (`docs/route-api.md`, "Errors"). */
export const ROUTE_ERROR_MESSAGES = {
  invalid_request: "The route request is invalid.",
  unsupported_version: "The route request version is not supported.",
  profile_not_found: "The profile does not exist.",
  payload_too_large: "The request body is larger than 64 KiB.",
  router_unavailable: "The router is not reachable.",
  route_timeout: "Route planning took too long.",
  internal_error: "Internal error.",
} as const;

/** A code the API itself answers with (the router's own errors pass through unchanged). */
export type RouteErrorCode = keyof typeof ROUTE_ERROR_MESSAGES;

/** Outcome of one route request: the status and JSON body to send. */
export interface RouteOutcome {
  status: number;
  body: unknown;
}

/** Plans routes for `POST /api/route`. */
export interface RouteService {
  /**
   * Validates the body (`validateRouteRequest`), resolves the profile with `ProfilesService.resolveRouterProfile`,
   * sends I1 with `requestId` and `traceparent`, and returns the router's status and body unchanged.
   *
   * @param body - The parsed JSON body, of any type (null when it was not JSON).
   * @returns The status and body to send. Expected failures (E1, E2, E4, E14, E15) come back as outcomes.
   * @throws Error only for programming errors; the route's handler maps them to E17.
   */
  plan(body: unknown): Promise<RouteOutcome>;
}

/** Dependencies of {@link createRouteService}. */
export interface RouteServiceDeps {
  profiles: ProfilesService;
  router: RouterClient;
  logger: Logger;
  newRequestId?: () => string;
}

const STATUS_BY_CODE: Record<RouteErrorCode, number> = {
  invalid_request: 400,
  unsupported_version: 400,
  profile_not_found: 404,
  payload_too_large: 413,
  router_unavailable: 503,
  route_timeout: 504,
  internal_error: 500,
};

/**
 * Build an API-made error outcome.
 *
 * @param code - Error code.
 * @param requestId - Id of the request.
 * @param details - Problems to report; defaults to none.
 * @returns The status and `{ version, requestId, error, message, details }` body.
 */
export function routeErrorOutcome(code: RouteErrorCode, requestId: string, details: ErrorDetail[] = []): RouteOutcome {
  const body = { version: 1, requestId, ...errorBody(code, ROUTE_ERROR_MESSAGES[code], details) };
  return { status: STATUS_BY_CODE[code], body };
}

/**
 * Read the number of variants of a router 200 body, for the log.
 *
 * @param reply - The router's reply.
 * @returns The count, or undefined when the reply is not a 200 with a `variants` array.
 */
function variantsReturned(reply: RouterReply): number | undefined {
  if (reply.status !== 200 || typeof reply.body !== "object" || reply.body === null) {
    return undefined;
  }
  const variants = (reply.body as Record<string, unknown>)["variants"];
  return Array.isArray(variants) ? variants.length : undefined;
}

/**
 * Read the `error` code of a router error body, for the log.
 *
 * @param reply - The router's reply.
 * @returns The code, or undefined when the status is 200 or the body has none.
 */
function errorCodeOf(reply: RouterReply): string | undefined {
  if (reply.status === 200 || typeof reply.body !== "object" || reply.body === null) {
    return undefined;
  }
  const code = (reply.body as Record<string, unknown>)["error"];
  return typeof code === "string" ? code : undefined;
}

/**
 * Build the route service.
 *
 * @param deps - Profiles service, router client, logger and an optional request id source.
 * @returns The service.
 */
export function createRouteService(deps: RouteServiceDeps): RouteService {
  const { profiles, router, logger } = deps;
  const newRequestId = deps.newRequestId ?? randomUUID;

  /**
   * Log `route.request` for an outcome built by the API and return it.
   *
   * @param outcome - The outcome.
   * @param stops - Number of stops, when known.
   * @returns The same outcome.
   */
  const answered = (outcome: RouteOutcome, stops: number | undefined): RouteOutcome => {
    const error = (outcome.body as { error: string }).error;
    logger.info({ status_code: outcome.status, stops, error }, "route.request");
    return outcome;
  };

  return {
    async plan(body) {
      const requestId = newRequestId();
      const checked = validateRouteRequest(body);
      if ("version" in checked) {
        return answered(routeErrorOutcome("unsupported_version", requestId), undefined);
      }
      if ("details" in checked) {
        return answered(routeErrorOutcome("invalid_request", requestId, checked.details), undefined);
      }
      const request = checked.value;
      const stopCount = request.stops.length;

      let profile;
      try {
        profile = await profiles.resolveRouterProfile(request.profileId, request.overrides);
      } catch (error) {
        if (error instanceof ProfileNotFoundError) {
          return answered(routeErrorOutcome("profile_not_found", requestId, error.details), stopCount);
        }
        if (error instanceof ProfileValidationError) {
          return answered(routeErrorOutcome("invalid_request", requestId, error.details), stopCount);
        }
        throw error;
      }

      const started = performance.now();
      let reply: RouterReply;
      try {
        reply = await router.route({
          version: 1,
          requestId,
          stops: request.stops,
          options: request.options,
          profile,
        });
      } catch (error) {
        if (error instanceof RouterTimeoutError) {
          logger.warn({ err: error, reason: "timeout" }, "router.call_failed");
          return answered(routeErrorOutcome("route_timeout", requestId), stopCount);
        }
        if (error instanceof RouterUnavailableError) {
          logger.warn({ err: error, reason: error.reason }, "router.call_failed");
          return answered(routeErrorOutcome("router_unavailable", requestId), stopCount);
        }
        throw error;
      }
      const routerMs = Math.round(performance.now() - started);
      logger.info(
        {
          status_code: reply.status,
          router_ms: routerMs,
          stops: stopCount,
          variants_returned: variantsReturned(reply),
          error: errorCodeOf(reply),
        },
        "route.request",
      );
      return { status: reply.status, body: reply.body };
    },
  };
}
