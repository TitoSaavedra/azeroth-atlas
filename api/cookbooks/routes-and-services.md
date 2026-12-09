# Routes, Services, Config, and Observability

Patterns for HTTP routing, layer boundaries, environment configuration, logging, and tracing in `api/`.

## Composition root and Hono wiring

- `api/src/main.ts` is the only composition root: it calls `loadConfig()`, `createLogger()`, `createPool()`, `migrateWithRetry()` (10 attempts, 2000 ms delay), builds repositories and services, passes them to `createApp()`, and starts `@hono/node-server` on `0.0.0.0` and `config.port`.
- `SIGTERM` and `SIGINT` handlers in `api/src/main.ts` close the HTTP server, drain `pool.end()`, and exit `0`.
- `api/src/http/app.ts` builds the `Hono` app from `AppServices` (`health`, `maps`, `annotations`, `logger`):
  - Attaches `requestLog(services.logger)` to `/api/*`.
  - Mounts `/api/health` (`api/src/http/routes/health.route.ts`), `/api/maps` (`api/src/http/routes/maps.route.ts`), and `/api/annotations` (`api/src/http/routes/annotations.route.ts`).
  - `app.onError` logs `{ err, method, path }` with `"unhandled error"` and returns `{ error: "internal_error" }` (500).
  - `app.notFound` returns `{ error: "not_found" }` (404).

## Layer boundaries

1. **Routes (`api/src/http/routes/`)**:
   - Export factory functions taking service interfaces (plus `logger` when body parsing logs warnings) and returning a `Hono` router.
   - Never import `pg` or run SQL.
   - `healthRoute` returns 200 when `report.db === "ok"`, 503 otherwise.
   - `mapsRoute` returns `maps.listMaps()` as JSON (200).
   - `annotationsRoute` wraps every handler in `handleRoute`: maps `AnnotationValidationError` to 400 (`{ error: "validation_error", message }`), `AnnotationNotFoundError` to 404 (`{ error: "not_found", message }`), and rethrows unexpected errors to `app.onError`.
   - `POST /api/annotations` accepts both `multipart/form-data` (`data` JSON string + optional `snapshot` PNG up to `MAX_SNAPSHOT_BYTES` = 10 MiB) and `application/json`.
   - `GET /api/annotations/:id/snapshot.png` sets `Content-Type: image/png` and `Cache-Control: private, max-age=0, must-revalidate`.
2. **Services (`api/src/services/`)**:
   - Export factory functions (`createHealthService`, `createMapsService`, `createAnnotationsService`) accepting repository interfaces and dependencies.
   - Own request payload validation, domain errors (`AnnotationValidationError`, `AnnotationNotFoundError`), snake_case to camelCase DTO mapping, `Date` to ISO-8601 conversion, and snapshot file I/O.
   - `api/src/services/health.service.ts` is the sole service accepting `pg.Pool` directly; it runs `SELECT 1` and returns `{ status: "degraded", db: "down" }` on error instead of throwing.
   - `api/src/services/maps.service.ts` exports `WORLD` (`sizeAdt: 128`, `minZoom: 0`, `maxZoom: 8`, `tileSize: 512`) and computes `world.importedAt` as the newest map `importedAt` (or `null` when empty).
3. **Repositories (`api/src/db/`)**:
   - Sole layer executing SQL. Return snake_case row shapes (`MapRow`, `AnnotationRecord`, `AnnotationReplyRow`).

## Environment configuration (`api/src/config/env.ts`)

`loadConfig(env = process.env)` reads boot-time environment variables once and fails fast on invalid values:

| Variable | Required | Default | Validation |
|---|---|---|---|
| `DATABASE_URL` | yes | - | Non-empty string; never log verbatim (contains credentials) |
| `PORT` | no | `3102` | Integer in `1..65535` |
| `LOG_LEVEL` | no | `info` | Passed to Pino |
| `OTEL_SERVICE_NAME` | no | `wowmap-api` | OpenTelemetry service name |
| `ANNOTATIONS_DIR` | no | `<cwd>/data/annotations` | Resolved via `path.resolve` |

## Logging and OpenTelemetry

- Follow `.claude/references/logging.md`: no `console.*`, constant event message strings, snake_case fields, errors under `err`, never log secrets, tokens, headers, query secrets, or request/response bodies.
- `api/src/logging/logger.ts` (`createLogger`) builds the Pino JSON logger with `service: "wowmap-api"`, ISO-8601 `time`, string `level`, and a `mixin()` that attaches `trace_id` and `span_id` from `trace.getActiveSpan()?.spanContext()` when a span is active.
- `api/src/http/middleware/request-log.ts` (`requestLog`) logs `"request started"` and `"request finished"` with `{ method, path, status, duration_ms }` (and `"request failed"` on throw). It extracts `new URL(c.req.url).pathname` so query strings are excluded.
- `api/src/telemetry/tracing.ts` initializes `NodeSDK` with `getNodeAutoInstrumentations` (`@opentelemetry/instrumentation-fs` disabled) and W3C Trace Context (`traceparent`). Production startup (`api/package.json` `start` script) preloads it via `node --import` so `http` and `pg` are patched before app modules load. No exporter is configured unless `OTEL_TRACES_EXPORTER` is set.

## Documentation requirement

- Add TSDoc comments (purpose, `@param`, `@returns`, `@throws`) on every function, method, and class (`eslint-plugin-jsdoc` in `mise run check`).
