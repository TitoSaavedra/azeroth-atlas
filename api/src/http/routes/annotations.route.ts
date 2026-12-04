import { Hono, type Context } from "hono";
import type { Logger } from "pino";
import {
  AnnotationNotFoundError,
  AnnotationValidationError,
  type AnnotationsService,
  MAX_SNAPSHOT_BYTES,
} from "../../services/annotations.service.js";

/**
 * Type guard checking whether a FormData entry is a binary `Blob` / `File`.
 *
 * @param entry - FormData field value.
 * @returns `true` if `entry` exposes `.arrayBuffer()` and numeric `.size`.
 */
function isBlobLike(entry: unknown): entry is { arrayBuffer(): Promise<ArrayBuffer>; size: number } {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "arrayBuffer" in entry &&
    typeof entry.arrayBuffer === "function" &&
    "size" in entry &&
    typeof entry.size === "number"
  );
}

/**
 * Parse a JSON request body, raising `AnnotationValidationError` when malformed.
 *
 * @param c - Hono request context.
 * @param logger - Pino logger for parse failure context.
 * @returns Parsed JSON value.
 * @throws AnnotationValidationError when the body is not valid JSON.
 */
async function parseJsonBody(c: Context, logger: Logger): Promise<unknown> {
  try {
    return await c.req.json();
  } catch (error) {
    logger.warn({ err: error, method: c.req.method, path: c.req.path }, "invalid JSON request body");
    throw new AnnotationValidationError("request body must be valid JSON");
  }
}

/**
 * Parse a `POST /api/annotations` request from either `multipart/form-data` or `application/json`.
 *
 * @param c - Hono request context.
 * @param logger - Pino logger for parse failure context.
 * @returns Parsed JSON payload and optional PNG snapshot bytes.
 * @throws AnnotationValidationError when Content-Type, multipart form, JSON part, or snapshot field is invalid.
 */
async function parseCreatePayload(
  c: Context,
  logger: Logger,
): Promise<{ payload: unknown; snapshot?: Buffer }> {
  const contentType = (c.req.header("content-type") ?? "").toLowerCase();

  if (contentType.includes("multipart/form-data")) {
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch (error) {
      logger.warn({ err: error, method: c.req.method, path: c.req.path }, "invalid multipart/form-data body");
      throw new AnnotationValidationError("request body must be valid multipart/form-data");
    }

    const dataEntry = formData.get("data");
    if (typeof dataEntry !== "string") {
      throw new AnnotationValidationError('multipart field "data" must be a JSON string');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(dataEntry);
    } catch (error) {
      logger.warn({ err: error, method: c.req.method, path: c.req.path }, 'invalid JSON in multipart "data"');
      throw new AnnotationValidationError('multipart field "data" must contain valid JSON');
    }

    const snapshotEntry = formData.get("snapshot");
    if (snapshotEntry === null) {
      return { payload };
    }
    if (!isBlobLike(snapshotEntry)) {
      throw new AnnotationValidationError('multipart field "snapshot" must be a PNG file');
    }
    if (snapshotEntry.size > MAX_SNAPSHOT_BYTES) {
      throw new AnnotationValidationError(`snapshot exceeds max size of ${MAX_SNAPSHOT_BYTES} bytes`);
    }

    const snapshot = Buffer.from(await snapshotEntry.arrayBuffer());
    return { payload, snapshot };
  }

  if (contentType.includes("application/json")) {
    const payload = await parseJsonBody(c, logger);
    return { payload };
  }

  throw new AnnotationValidationError('Content-Type must be "application/json" or "multipart/form-data"');
}

/**
 * Execute an annotation route handler and map domain errors to HTTP 400 / 404 responses.
 *
 * @param c - Hono request context.
 * @param handler - Async route handler returning a `Response`.
 * @returns The handler response or a structured 400/404 JSON error response.
 * @throws Error for unexpected non-domain errors so the app-level error handler logs and returns 500.
 */
async function handleRoute(c: Context, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof AnnotationValidationError) {
      return c.json({ error: "validation_error", message: error.message }, 400);
    }
    if (error instanceof AnnotationNotFoundError) {
      return c.json({ error: "not_found", message: error.message }, 404);
    }
    throw error;
  }
}

/**
 * Build the Hono sub-router for `/api/annotations` endpoints.
 *
 * @param annotations - Annotations business service.
 * @param logger - Structured Pino logger.
 * @returns Configured Hono router.
 */
export function annotationsRoute(annotations: AnnotationsService, logger: Logger): Hono {
  const route = new Hono();

  route.get("/", (c) =>
    handleRoute(c, async () => {
      const result = await annotations.listAnnotations({
        status: c.req.query("status"),
        kind: c.req.query("kind"),
        mapId: c.req.query("mapId"),
      });
      return c.json(result, 200);
    }),
  );

  route.get("/:id", (c) =>
    handleRoute(c, async () => {
      const dto = await annotations.getAnnotation(c.req.param("id"));
      return c.json(dto, 200);
    }),
  );

  route.get("/:id/snapshot.png", (c) =>
    handleRoute(c, async () => {
      const png = await annotations.readSnapshot(c.req.param("id"));
      if (!png) {
        return c.json({ error: "not_found", message: "snapshot not found" }, 404);
      }
      return c.body(new Uint8Array(png), 200, {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=0, must-revalidate",
      });
    }),
  );

  route.post("/", (c) =>
    handleRoute(c, async () => {
      const { payload, snapshot } = await parseCreatePayload(c, logger);
      const created = await annotations.createAnnotation(payload, snapshot);
      return c.json(created, 201);
    }),
  );

  route.patch("/:id", (c) =>
    handleRoute(c, async () => {
      const payload = await parseJsonBody(c, logger);
      const updated = await annotations.updateAnnotation(c.req.param("id"), payload);
      return c.json(updated, 200);
    }),
  );

  route.patch("/:id/status", (c) =>
    handleRoute(c, async () => {
      const payload = await parseJsonBody(c, logger);
      const updated = await annotations.updateStatus(c.req.param("id"), payload);
      return c.json(updated, 200);
    }),
  );

  route.post("/:id/replies", (c) =>
    handleRoute(c, async () => {
      const payload = await parseJsonBody(c, logger);
      const reply = await annotations.createReply(c.req.param("id"), payload);
      return c.json(reply, 201);
    }),
  );

  route.delete("/:id", (c) =>
    handleRoute(c, async () => {
      await annotations.deleteAnnotation(c.req.param("id"));
      return c.body(null, 204);
    }),
  );

  return route;
}
