import { Hono, type Context } from "hono";
import type { Logger } from "pino";
import {
  ProfileIsDefaultError,
  ProfileNotFoundError,
  ProfileValidationError,
  type ProfilesService,
} from "../../services/profiles.service.js";
import { errorBody } from "../error-body.js";

const INVALID_ID_MESSAGE = "The id is not a positive integer.";
const NOT_FOUND_MESSAGE = "The profile does not exist.";
const IS_DEFAULT_MESSAGE = "The default profile cannot be deleted.";
const INVALID_PROFILE_MESSAGE = "The profile is invalid.";
const INTERNAL_MESSAGE = "Internal error.";
const ID_PATTERN = /^[1-9][0-9]{0,15}$/;

/**
 * Parse the `:id` path segment.
 *
 * @param raw - Raw path segment.
 * @returns The id, or null when it is not a positive integer up to `Number.MAX_SAFE_INTEGER`.
 */
function parseId(raw: string): number | null {
  if (!ID_PATTERN.test(raw)) {
    return null;
  }
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * Build Hono routes for `/api/profiles`.
 *
 * @param service - Profiles service.
 * @param logger - Structured Pino logger.
 * @returns Configured Hono router.
 */
export function profilesRoute(service: ProfilesService, logger: Logger): Hono {
  const route = new Hono();

  /**
   * Answer E3 for a bad id.
   *
   * @param c - Request context.
   * @returns The 400 response.
   */
  const invalidId = (c: Context) =>
    c.json(errorBody("invalid_id", INVALID_ID_MESSAGE, [{ path: "id", problem: "type" }]), 400);

  /**
   * Map a service error to its response; unknown errors are logged once and answered as E17.
   *
   * @param c - Request context.
   * @param error - The thrown value.
   * @returns The error response.
   */
  const failure = (c: Context, error: unknown) => {
    if (error instanceof ProfileValidationError) {
      return c.json(errorBody("invalid_profile", INVALID_PROFILE_MESSAGE, error.details), 400);
    }
    if (error instanceof ProfileNotFoundError) {
      return c.json(errorBody("profile_not_found", NOT_FOUND_MESSAGE, error.details), 404);
    }
    if (error instanceof ProfileIsDefaultError) {
      return c.json(errorBody("profile_is_default", IS_DEFAULT_MESSAGE), 409);
    }
    logger.error({ err: error, method: c.req.method, path: c.req.path }, "profile request failed");
    return c.json(errorBody("internal_error", INTERNAL_MESSAGE), 500);
  };

  /**
   * Read the JSON body, or answer E6 when it is not JSON. A request whose Content-Type is not
   * `application/json` is refused before parsing, so a cross-origin "simple" request cannot write.
   *
   * @param c - Request context.
   * @returns The parsed body, or null when the type or parsing failed (the caller answers).
   */
  const readBody = async (c: Context): Promise<{ body: unknown } | null> => {
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    const isJsonType = /^application\/json\s*(;|$)/.test(contentType);
    if (!isJsonType) {
      return null;
    }
    try {
      return { body: (await c.req.json()) as unknown };
    } catch {
      return null;
    }
  };
  const notJson = (c: Context) =>
    c.json(errorBody("invalid_profile", INVALID_PROFILE_MESSAGE, [{ path: "", problem: "type" }]), 400);

  route.get("/", async (c) => {
    try {
      return c.json(await service.list(), 200);
    } catch (error) {
      return failure(c, error);
    }
  });

  route.get("/:id", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return invalidId(c);
    }
    try {
      return c.json(await service.get(id), 200);
    } catch (error) {
      return failure(c, error);
    }
  });

  route.post("/", async (c) => {
    const parsed = await readBody(c);
    if (parsed === null) {
      return notJson(c);
    }
    try {
      const profile = await service.create(parsed.body);
      c.header("Location", `/api/profiles/${String(profile.id)}`);
      return c.json(profile, 201);
    } catch (error) {
      return failure(c, error);
    }
  });

  route.put("/:id", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return invalidId(c);
    }
    const parsed = await readBody(c);
    if (parsed === null) {
      return notJson(c);
    }
    try {
      return c.json(await service.update(id, parsed.body), 200);
    } catch (error) {
      return failure(c, error);
    }
  });

  route.delete("/:id", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === null) {
      return invalidId(c);
    }
    try {
      await service.remove(id);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error);
    }
  });

  return route;
}
