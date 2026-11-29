# Tasks: walking-skeleton

Groups 1 and 2 are built in parallel on separate branches. They only meet at the contract below.

## Contract between the importer and the app
- Command: `wowmap-import terrain --map-id 0`. The environment sets `WOW_ROOT=/wow`, `WOW_PRODUCT=wowf`,
  `TILES_DIR=/tiles`, `CACHE_DIR=/cache` and `DATABASE_URL`.
- Output: `/tiles/terrain/{mapId}/{z}/{x}/{y}.webp`, plus an upserted row in `maps`.
- The `maps` table is created by `db/migrations/001_maps.sql`, which the API applies at startup. Its columns are
  `id int pk`, `internal_name text`, `build text`, `min_zoom int`, `max_zoom int`, `tile_size int`,
  `adt_min_x int`, `adt_max_x int`, `adt_min_y int`, `adt_max_y int` and `imported_at timestamptz`.

## Group 1: wowread + importer (`importer/`)
- [x] `wowread` CASC: `.build.info`, build config, local `.idx` indices, `data.###` archives, BLTE (modes N and Z,
      with E skipped and logged), encoding, and a modern root (MFST) lookup by FileDataID.
- [x] Listfile download into the cache, and name-to-FileDataID lookup.
- [x] WDT `MAID` reader, BLP decode (through Pillow), and the tile pyramid (z 6 down to 0, 512 px WebP).
- [x] `maps` upsert and JSON/OTel logging.
- [x] Unit tests, run by `mise run test`: the importer's format parsing and data math (`.build.info`, build config,
      BLTE modes and layouts, archive entries, local indices, encoding, root, WDT MAID, listfile, pyramid tile math,
      log redaction), plus the API services and migration runner and the web's map geometry and i18n completeness.
      All synthetic and offline.
- [x] The `importer/Dockerfile` (Python 3.12 + uv).

## Group 2: Docker, API and web
- [x] `docker-compose.yml`:
  - `db`, `api` and `web`, plus `importer` under a profile;
  - the volumes `wowmap-pg`, `wowmap-tiles` and `wowmap-cache`;
  - the WoW install mounted read-only;
  - the ports 5433, 3102 and 3100.
- [x] The API (Node + Hono + TypeScript): a migration runner, `/api/health`, `/api/maps`, and OTel with JSON logs.
- [x] The web app (Vite + Svelte + TypeScript): MapLibre GL (replaced Leaflet after the first run), the Terrain view, i18n es/en with a switcher,
      the empty state, and `traceparent` on fetch.
- [x] Caddy: serves the web build, `/tiles/*` from the volume, and `/api/*` through to the API.
- [x] `mise.toml` tasks: `up`, `down`, `logs`, `import`, `dev`, `check`, `test` and `check-specs`.

## Group 3: integrate + verify
- [x] Merge both groups (build checks pass: `mise run check`, all Docker images build).
- [ ] Run `mise run up` and `mise run import` together with the owner, and check the scorecard.
