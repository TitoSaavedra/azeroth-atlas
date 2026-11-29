# Change: walking-skeleton

## Why
Roadmap Phase 1. Before any points, routes or 3D, we need the whole pipe working end to end: read the real client,
build map tiles, store metadata in Postgres, serve everything from Docker and show it in the browser. Every later
phase builds on these pieces.

## What changes
- **`wowread`** is a new Python package of our own, written from the public format docs (wowdev.wiki). It reads the
  local CASC storage (`.build.info`, build config, local indices, encoding, root, BLTE) for product `wowf`, and decodes
  the WDT `MAID` chunk and the minimap BLP textures.
- **The importer** (`wowmap-import`) runs as a one-shot Docker service. It reads the client read-only, builds the
  512 px WebP tile pyramid of the **Eastern Kingdoms** (map 0) terrain view from the minimap tiles, and writes a row
  in the `maps` table.
- **Docker Compose** runs `db` (PostGIS), `api` (Node + Hono) and `web` (Caddy + Svelte), plus the `importer`
  profile.
- **The API** applies the SQL migrations at startup and exposes `/api/health` and `/api/maps`.
- **The web app** is a Leaflet (`CRS.Simple`) Terrain view of the imported map, with an es/en language switcher.
- **Observability:** JSON logs with `trace_id` and `span_id` in the importer and the API, and `traceparent`
  propagated from web to API.
- **`mise.toml`** gets the tasks `up`, `down`, `logs`, `import`, `dev`, `check`, `test` and `check-specs`.

## Affected capabilities
- New capability: `client-import`, covering how the client is read and how terrain tiles are built.
- New capability: `map-viewer`, covering how the terrain view is served and shown.

## Out of scope
- Other continents, relief shading, the world map and 3D.
- Any points, layers, search or cards.
- DB2 tables. In this change map names come from i18n keys, not from the client.
