# Capability: map-viewer

> LIVING truth: keep this current. Changes arrive as `specs/changes/<name>/spec-delta.md` and are merged here when
> the change is archived. This file always describes what the system does *now*.

## Purpose
Show the imported maps in the browser as a smooth, Google-Maps-like Terrain view, served entirely from local Docker.

## Requirements
- `http://127.0.0.1:3100` (Caddy) serves:
  - the web app;
  - `/tiles/*` from the tile volume, read-only, with `Cache-Control: immutable`;
  - `/api/*`, proxied to the API on 3102.
- The API applies the SQL migrations at startup and exposes:
  - `GET /api/health`, which reports the database status (503 when the DB is down);
  - `GET /api/maps`, which lists the imported maps with their zoom range, tile size, ADT bounds and import time.
- The Terrain view uses MapLibre GL (WebGL):
  - Tiles are 512 px raster tiles in the XYZ scheme, from the map's `minZoom`/`maxZoom`, with 2 overzoom levels.
  - The tile URLs carry `?v=<importedAt>`, so a re-import is never served stale.
  - The map fits the ADT bounds, and panning stays within half an ADT of them.
  - Wheel zoom is continuous and smooth.
  - Rotation is allowed, with a compass that resets to north. Pitch is off in 2D.
  - The style uses no external resource, so the app works fully offline.
- Every visible text is an i18n key with `es` and `en` (neutral Spanish). Both catalogs must have the same keys,
  which a unit test enforces. The language choice is remembered.
- The API logs every request as JSON with `trace_id` and `span_id`, and honors a `traceparent` header. The web app
  sends `traceparent` only on `/api/` requests, never on tiles.
- When no map has been imported, a translated message tells the owner to run `mise run import`.

## Behavior / scenarios
- **Given** map 0 was imported, **when** the owner opens `127.0.0.1:3100`, **then** the Eastern Kingdoms terrain
  shows, and they can zoom smoothly from the whole continent down to one ADT.
- **Given** nothing was imported yet, **when** the owner opens the app, **then** a translated message says to run
  `mise run import`.

## Notes
- The geometry (ADT ↔ lng/lat, bounds, tile URLs) is a pure module (`web/src/map/terrain-geometry.ts`), unit-tested.
  `web/src/map/terrain-map.ts` is the only module that imports MapLibre.
- Water outside the land shows as the dark map background for now.
