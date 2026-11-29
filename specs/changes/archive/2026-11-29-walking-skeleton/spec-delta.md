# Spec delta: walking-skeleton

## Capability: client-import (new)

### Added requirements
- The importer only ever reads the WoW install, which is mounted read-only at `/wow`. It never writes there.
- `wowread` is our own code, written from the wowdev.wiki docs. No code is copied from OpenMap or any other
  tool.
- The product (`wowf`) is chosen from the `.build.info` row whose `Product` is `wowf`. The `Data` folder is shared
  with other products.
- File names resolve through the community listfile. The importer downloads it once into the cache volume
  (`/cache`) and never commits it.
- The minimap texture for each ADT comes from the map's WDT `MAID` chunk (its minimap texture FileDataID). If an ADT
  has no minimap texture, that tile is skipped.
- Tiles are 512 px WebP, written to `/tiles/terrain/{mapId}/{z}/{x}/{y}.webp`.
  - At the max zoom (`z = 6`), one tile is exactly one ADT, so the 64 × 64 ADT grid is 64 × 64 tiles.
  - Each lower zoom halves the grid by merging 2 × 2 tiles.
  - Tiles with no data are not written.
- After a successful import, the importer upserts the row for that map in `maps`. The row holds the id, internal name,
  build, min and max zoom, tile size, the ADT bounds and the import time.
- Every run logs JSON with `trace_id`, `span_id`, the level, the start and end of each step with its duration, and the
  counts of tiles read, written and skipped. Errors are logged with their stack.
- Encrypted or missing files are logged as warnings and skipped. They don't abort the run.

### Added scenarios
- **Given** the client is mounted and the DB is up, **when** `mise run import` runs for map 0, **then** the terrain
  tiles exist for z 0 to 6 and `maps` has a row for map 0 with the client build.
- **Given** an import has already run, **when** it runs again, **then** it overwrites the tiles and updates the row.
  There are no duplicates.

## Capability: map-viewer (new)

### Added requirements
- `http://127.0.0.1:3100` serves the web app. `/tiles/*` serves the tile volume read-only, and `/api/*` proxies to
  the API.
- `GET /api/maps` lists the imported maps with their zoom range and bounds. `GET /api/health` reports the database
  status.
- The Terrain view uses MapLibre GL (raster source, XYZ scheme) with the source `maxzoom` taken from `/api/maps`. Zoom and pan stay within the
  map bounds. Wheel zoom is continuous and smooth (GPU), with no jumps between whole levels.
- Every visible text is an i18n key with `es` and `en` (neutral Spanish). The language switcher remembers the choice.
- Every API request logs JSON with `trace_id` and `span_id`. A `traceparent` sent by the web app is honored.

### Added scenarios
- **Given** map 0 was imported, **when** the owner opens `127.0.0.1:3100`, **then** the Eastern Kingdoms terrain
  shows, and they can zoom from the whole continent down to one ADT.
- **Given** nothing was imported yet, **when** the owner opens the app, **then** a translated message says to run
  `mise run import`.
