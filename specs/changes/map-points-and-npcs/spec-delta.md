# Spec Delta: map-points-and-npcs

## 1. Database (`db/migrations/004_map_points_and_npcs.sql`)

- **`npcs` table:**
  - `id integer PRIMARY KEY` (creature entry ID from QuestieDB Forever).
  - `name text NOT NULL`, `subname text`, `faction text` (`alliance | horde | neutral`).
  - `category text NOT NULL` (`service | flight_master | normal | elite | rare | rare_elite | boss`).
  - `service_kind text` (`vendor | repair | innkeeper | banker | auctioneer | stable | class_trainer | prof_trainer | spirit | mailbox | null`).
  - `rank integer NOT NULL DEFAULT 0` (0 normal, 1 elite, 2 rare elite, 3 boss, 4 rare).
  - `npc_flags bigint NOT NULL DEFAULT 0`.
- **`map_points` table:**
  - `id bigserial PRIMARY KEY`.
  - `layer text NOT NULL` (e.g. `services`, `flights`, `mobs`).
  - `kind text NOT NULL` (e.g. `vendor`, `flight_master`, `elite`).
  - `icon text NOT NULL` (icon key matching OpenMap sprite name).
  - `map_id integer NOT NULL REFERENCES maps(id)`.
  - `npc_id integer REFERENCES npcs(id)`.
  - `label text NOT NULL`, `sublabel text`.
  - `meta jsonb NOT NULL DEFAULT '{}'::jsonb`.
  - `geom geometry(Point, 4326) NOT NULL` + spatial index + `(layer, map_id)` index.

## 2. Importer (`importer/src/wowmap_import/`)

- Add `wowmap-import npcs` CLI subcommand:
  - Reads QuestieDB Forever (`QuestieDB_Forever.toc` CBOR+base64) from `_forever_` (read-only).
  - Maps `npcFlags` and OpenMap `Townsfolk` rules to `(category, service_kind, icon)`.
  - Upserts `npcs` and `map_points` (`layer = 'services'` and `layer = 'flights'`) into Postgres.
  - Converts OpenMap icon textures (`Interface\Minimap\Tracking\*`, `ObjectIcons`, `Media/Textures/*`) to local PNGs under the tiles/assets volume (never committed to git).

## 3. API (`api/src/http/routes/layers.route.ts`)

- `GET /api/layers/:layer?map=:mapId`
  - Validates `:layer` (`services | flights | mobs`) and `map` (integer `mapId`).
  - Returns `200` compressed GeoJSON `FeatureCollection` with `Point` geometries and properties:
    `{ id, layer, kind, category, serviceKind, icon, label, sublabel, faction, rank }`.
  - Emits OpenTelemetry span/logs with `traceparent`.

## 4. Web (`web/src/map/points-layer.ts` + UI)

- **Decoupled `PointsLayer`:**
  - Fetches `/api/layers/{layer}?map={mapId}` only for the active map(s) in view.
  - Registers OpenMap PNGs as MapLibre image sprites.
  - Renders clustered and unclustered symbol layers with `icon-allow-overlap` tuning, hover tooltip, and click selection.
- **Filter controls (es/en i18n):**
  - Toggle visibility per layer (`services`, `flight_master`) and per `service_kind`.
