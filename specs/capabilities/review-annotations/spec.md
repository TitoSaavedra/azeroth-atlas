# Capability: review-annotations

## Purpose
Store review annotations (pin, rect, polygon, arrow) with automatic map context and a PNG snapshot, in Postgres and on
disk, and expose them over HTTP and to agents through `mise run annotations`. No drawing UI exists in the current system.

## Database (`db/migrations/003_annotations.sql`)
- Enables PostGIS (`CREATE EXTENSION IF NOT EXISTS postgis`).
- `annotations`:
  - `id bigserial PRIMARY KEY`;
  - `tool_type text NOT NULL CHECK (tool_type IN ('pin','rect','polygon','arrow'))`;
  - `kind text CHECK (kind IS NULL OR kind IN ('bug','visual','idea','question'))`;
  - `status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved'))`;
  - `body text NOT NULL`;
  - `geom geometry(Geometry, 4326) NOT NULL`, GiST index `annotations_geom_gix`;
  - `geometry_world jsonb NOT NULL` (world-grid coordinates and bbox);
  - `context jsonb NOT NULL` (`underneath`, `camera`, `layers`, `build`, `client`);
  - `snapshot_filename text` (nullable);
  - `created_at`, `updated_at timestamptz NOT NULL DEFAULT now()`.
- `annotation_replies`: `id bigserial PRIMARY KEY`, `annotation_id bigint NOT NULL REFERENCES annotations(id) ON DELETE CASCADE`,
  `author text NOT NULL`, `body text NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`.

## Snapshots
- Stored on disk under `ANNOTATIONS_DIR` (default `/var/lib/wowmap/annotations` in the container, volume `wowmap-annotations`) as `<id>.png`.
- Never committed to git.
- Deleting an annotation removes its row, its replies (cascade) and its PNG. A missing PNG is logged as `warn` and does not block deletion.

## HTTP API (`/api/annotations`)
- `GET /api/annotations`: query `status` (`open | resolved | all`, default `open`), `kind`, `mapId` (matches `context.underneath.maps[*].id`).
  Returns `{ annotations: AnnotationDto[] }`, newest first (`created_at DESC, id DESC`), each with `replies`.
- `GET /api/annotations/:id`: `AnnotationDto`. `404` when missing, `400` on an invalid id.
- `GET /api/annotations/:id/snapshot.png`: `image/png`, `Cache-Control: private, max-age=0, must-revalidate`. `404` when absent.
- `POST /api/annotations`: `multipart/form-data` (part `data` JSON, optional part `snapshot` PNG, max 10 MiB, PNG magic checked)
  or `application/json`. Returns `201` with `AnnotationDto`. Geometry is converted with `ST_SetSRID(ST_GeomFromGeoJSON(...), 4326)`.
- `PATCH /api/annotations/:id`: any subset of `body`, `kind`, `status`, `geometry` (GeoJSON and `geometryWorld`). Returns `200`.
- `PATCH /api/annotations/:id/status`: `{ status: "open" | "resolved" }`. Returns `200`.
- `POST /api/annotations/:id/replies`: `{ author, body }`. Returns `201` with `AnnotationReplyDto`; touches the parent `updated_at`.
- `DELETE /api/annotations/:id`: `204`; `404` when missing.
- Every handler propagates `traceparent`, logs one JSON record with duration and error context, and validates input with explicit `400` errors.

## DTO
- `id` (string), `toolType`, `kind`, `status`, `body`.
- `geometry.lngLat`: GeoJSON `Point`, `LineString` or `Polygon` in `[lng, lat]`.
- `geometry.world`: same shape in `[worldX, worldY]` ADT units (`0..sizeAdt`).
- `bbox.lngLat`: `[minLng, minLat, maxLng, maxLat]`; `bbox.world`: `[minX, minY, maxX, maxY]`.
- `toolType` geometry: `pin` = Point, `rect` and `polygon` = Polygon, `arrow` = LineString `[tail, head]`.
- `underneath.maps[]`: `{ id, internalName, adts }` for every map whose footprint intersects `bbox.world`.
- `underneath.chunks[]`: `{ mapId, adt, cx, cy }` when the selection is a pin or spans at most 1 ADT; otherwise `[]`.
- `underneath.z8Tiles[]`: `"8/{tx}/{ty}"` tiles covering `bbox.world`, deduplicated.
- `camera`: `{ center, zoom, bearing, pitch, mode }`.
- `layers`: `{ waterAnimation, gridOverlay, buildings, language }`.
- `build`: `{ gitCommit, gitBranch, worldImportedAtMs, maps[] }`.
- `client`: `{ userAgent, viewport: { width, height }, devicePixelRatio }`.
- `snapshotUrl`: `/api/annotations/{id}/snapshot.png` when a snapshot exists, else `null`.
- `createdAt`, `updatedAt`: ISO 8601 strings.
- `AnnotationReplyDto`: `id`, `annotationId`, `author`, `body`, `createdAt`.

## CLI
- `mise run annotations` reads `GET {API_URL}/api/annotations?status=open` (default `http://127.0.0.1:3102`) and prints ID, kind, tool,
  body, map, ADTs, chunks, z8 tiles, snapshot URL and replies. Prints a clear message when none are open or the API is unreachable.

## Agent workflow
- Before map work, agents run `mise run annotations`, fix what is open, then append `done in <commit>` with
  `POST /api/annotations/:id/replies` and set `PATCH /api/annotations/:id/status` to `resolved`.
