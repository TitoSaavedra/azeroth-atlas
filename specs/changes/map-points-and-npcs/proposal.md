# Change: map-points-and-npcs

> Partly archived 2026-12-08: the `PointsLayer` part (MapLibre clustering, OpenMap sprites, tooltips, click selection and filters) and the `map-viewer` changes were web-only and are abandoned with the MapLibre/WebGL2 frontend (tag `archive/webgl-renderer`). The `db` migration `004_map_points_and_npcs.sql`, the `wowmap-import npcs` command and the `GET /api/layers/:layer` endpoint remain valid.

## Why

The map currently renders terrain, liquids, 3D buildings and foliage, but has no interactive points of interest or NPCs. The owner needs service NPCs and flight masters visible on the map using OpenMap's icon set, built on a **decoupled points system** and a **typed NPC domain** so that future additions (elites, rare mobs, normal enemies, gather nodes, user pins) plug into the same layer and storage model without rework.

## What changes

- **Decoupled Points / Pins engine (`web` + `api`):**
  - Generic `PointsLayer` in MapLibre supporting GeoJSON clustering, OpenMap PNG icon sprites, hover tooltips, click selection and per-type visibility filters.
  - Generic layer endpoint `GET /api/layers/:layer?map=:mapId` returning compressed GeoJSON (`FeatureCollection`) with typed properties (`id`, `kind`, `category`, `icon`, `name`, `subname`, `faction`, `rank`).
- **Typed NPC domain (`db` + `importer` + `api`):**
  - New migration `004_map_points_and_npcs.sql` with decoupled `map_points` (generic spatial points) and `npcs` (typed NPC metadata: `category` = `service | flight_master | normal | elite | rare | rare_elite | boss`, `service_kind`, `rank`, `faction`).
  - New importer command `wowmap-import npcs` decoding QuestieDB Forever (CBOR + base64) from the read-only `_forever_` install, cross-checking positions/kinds against OpenMap data, and exporting OpenMap's icon textures (`.blp` / `.tga`) to local PNGs (not committed to git).
- **Initial active scope:**
  - Service NPCs (`vendor`, `repair`, `innkeeper`, `banker`, `auctioneer`, `stable`, `class_trainer`, `prof_trainer`, `spirit`, `mailbox`) and `flight_master` pins.

## Affected capabilities

- `map-viewer` (modified): decoupled `PointsLayer`, OpenMap icon sprites, hover tooltips and filter controls.
- `client-import` (modified): `wowmap-import npcs` and OpenMap icon PNG extraction.
- `api` (modified): `GET /api/layers/:layer?map=:mapId` endpoint.

## Out of scope

- Transport routes (flight paths, boats, zeppelins), dashed hover-animated arrows and low-poly vehicle models (covered by the follow-up `transport-routes-and-vehicles` change).
- Importing or rendering `normal`, `elite`, `rare`, `rare_elite` or `boss` enemy spawns in the UI (the schema and types support them; enabling them is a follow-up).
- Committing extracted OpenMap/Blizzard PNG icons or QuestieDB data to git.
