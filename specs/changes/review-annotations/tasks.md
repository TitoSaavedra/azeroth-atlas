# Tasks: review-annotations

## Group 1: DB migration, PostGIS & Docker storage
- [ ] Add `db/migrations/003_annotations.sql`: idempotent `CREATE EXTENSION IF NOT EXISTS postgis;`, `annotations` table (`geometry(Geometry, 4326)` + GiST index, `tool_type`, `kind`, `status`, `body`, `geometry_world`, `context`, `snapshot_filename`, `created_at`, `updated_at`), and `annotation_replies` table (`id`, `annotation_id` FK `ON DELETE CASCADE`, `author`, `body`, `created_at`).
- [ ] Update `docker-compose.yml`: add `wowmap-annotations` volume mounted to `api` (`ANNOTATIONS_DIR=/var/lib/wowmap/annotations`), and pass git build-args (`VITE_GIT_COMMIT`, `VITE_GIT_BRANCH`) to `web` build.

## Group 2: API repository, service, routes & tests
- [ ] Add annotation config (`ANNOTATIONS_DIR`) and DB repository (`api/src/db/annotations.repo.ts`) using parameterized PostGIS queries (`ST_SetSRID(ST_GeomFromGeoJSON(...), 4326)`, `ST_AsGeoJSON(geom)`) and reply CRUD.
- [ ] Add annotation service (`api/src/services/annotations.service.ts`) managing validation, atomic snapshot PNG persistence/deletion on disk, status shortcuts, and DTO mapping (`AnnotationDto`, `AnnotationReplyDto`).
- [ ] Add Hono routes (`api/src/http/routes/annotations.routes.ts`) for `GET /api/annotations`, `GET /api/annotations/:id`, `GET /api/annotations/:id/snapshot.png`, `POST /api/annotations` (`multipart/form-data` & `application/json`), `PATCH /api/annotations/:id`, `PATCH /api/annotations/:id/status`, `POST /api/annotations/:id/replies`, and `DELETE /api/annotations/:id`, with OpenTelemetry `traceparent`, pino structured logs + duration + error logging, and complete TSDoc.
- [ ] Write API unit/integration tests covering validation, multipart & JSON creation, snapshot serving/cleanup, status filtering (`open`/`resolved`/`all`, `kind`, `mapId`), replies, and error cases.

## Group 3: Web geometry/context capture & build metadata
- [ ] Inject `gitCommit` and `gitBranch` at build time via Vite `define` (`web/vite.config.ts` + `web/Dockerfile` build-args with safe fallbacks).
- [ ] Add pure module `web/src/map/annotation-context.ts` (no MapLibre import) computing `geometry.world`, `bbox` (`lngLat` & `world`), `underneath.maps` + ADT `x_y` list, `underneath.chunks` (when pin or bbox <= 1 ADT), `underneath.z8Tiles`, and assembling `AnnotationContext`.
- [ ] Add unit tests for `annotation-context.ts` covering all 4 tool types (`pin`, `rect`, `polygon`, `arrow`), multi-map/ADT crossings, chunk boundary rule (`<= 1 ADT` vs `> 1 ADT`), and `z8` tile coverage.

## Group 4: Web drawing toolbar, overlay, popover, snapshot capture & i18n
- [ ] Add typed API client functions (`web/src/api/annotations.ts`) for CRUD, replies, status toggle, and multipart snapshot upload.
- [ ] Encapsulate MapLibre annotation rendering, interactive drawing (`pin`, `rect`, `polygon`, `arrow` with arrowhead), hit-testing, and composited PNG snapshot capture inside `web/src/map/`.
- [ ] Add UI components: compact drawing toolbar (`pin`, `rect`, `polygon`, `arrow`, visibility toggle, `open`/`resolved`/`all` filter), save prompt (`body`, optional `kind`), and annotation detail drawer/popover (view context + snapshot, edit, reply, resolve/reopen, delete).
- [ ] Add `es` and `en` i18n keys for every visible annotation string and verify i18n catalog parity tests pass.

## Group 5: Developer/agent workflow, verification & review
- [ ] Add `mise run annotations` task in `mise.toml` to print open annotations from the local API.
- [ ] Add `AGENTS.md` rule requiring agents to read open annotations (`mise run annotations`) before map work and reply/resolve fixed items.
- [ ] Run `mise run test`, `mise run check`, `mise run check-specs`, and manual UI + `curl` verification against Docker stack.
