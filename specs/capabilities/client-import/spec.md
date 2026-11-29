# Capability: client-import

> LIVING truth: keep this current. Changes arrive as `specs/changes/<name>/spec-delta.md` and are merged here when
> the change is archived. This file always describes what the system does *now*.

## Purpose
Read the local WoW Forever client once, read-only, and turn it into the app's own data: map tiles on disk and rows in
Postgres. At runtime the app never touches the game.

## Requirements
- The WoW install is mounted read-only at `/wow`, and the importer never writes there.
- `wowread` is our own Python package, written from the wowdev.wiki docs, with no code copied from other tools. It
  depends only on the standard library and Pillow. It knows nothing about the importer, the database, logging or
  environment variables.
- The product is the `.build.info` row whose `Product` is `wowf`. The `Data` folder is shared with other products.
- Archive entries come in two layouts:
  - a 30-byte local header with BLTE at +30, where the index size includes the header;
  - BLTE directly at the index offset.

  The reader checks the magic at the offset to tell them apart. Anything else is a `FormatError` that names the
  archive and offset.
- BLTE modes N and Z are decoded. Encrypted (E) blocks are logged as warnings and skipped, and don't abort the run.
- File names resolve through the community listfile, which is downloaded once into the cache volume (`/cache`) and
  never committed.
- Terrain tiles:
  - They come from each ADT's minimap texture (WDT `MAID`, entry `Y*64 + X`, the 8th FileDataID).
  - They are 512 px WebP, written to `/tiles/terrain/{mapId}/{z}/{x}/{y}.webp`. At z = 6 one tile is one ADT, each
    lower zoom merges 2 × 2 tiles, and tiles with no data are not written.
- After a run with no failed tiles, the importer upserts the map's row in `maps` (id, internal name, build, zoom
  range, tile size, ADT bounds, import time). If any tile failed, the row is not written.
- Logs are JSON with `trace_id` and `span_id`, the start, end and duration of each step, and the tile counts. Absolute
  paths are redacted only on path boundaries.
- Supported maps: 0 (`azeroth`, Eastern Kingdoms).

## Behavior / scenarios
- **Given** the client is mounted and the DB is up, **when** `mise run import` runs, **then** all 736 Eastern Kingdoms
  tiles are written (about 14 s) and the `maps` row for map 0 carries the client build.
- **Given** an import already ran, **when** it runs again, **then** the tiles are overwritten and the row is updated,
  with no duplicates.

## Notes
- Format quirks found on the real client are in `.me/research/wowread-format-probes/findings.md` and
  `.me/research/blte-magic-failures/findings.md`.
- Unit tests use synthetic bytes only (`importer/tests/`).
