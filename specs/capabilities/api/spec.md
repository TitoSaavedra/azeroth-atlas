# Capability: api

## Purpose
Serve the local map metadata, the map layers and the review annotations from Postgres/PostGIS, on loopback only.

## Runtime
- Node, Hono, TypeScript strict. Listens on `127.0.0.1:3102` (container port `3102`).
- Applies `db/migrations/*.sql` in filename order at startup. Each migration runs once.
- Logs every request as one JSON line with `trace_id` and `span_id`. Honours the `traceparent` header.
- Never logs secrets, tokens or personal data.

## Endpoints

| Method | Path | Response |
|---|---|---|
| GET | `/api/health` | `200` when the database answers, `503` otherwise. |
| GET | `/api/maps` | `200` with `{ world, maps }` (below). |
| GET | `/api/layers/:layer?map=:mapId` | `200` compressed GeoJSON `FeatureCollection` of `Point` features. |
| (annotations) | `/api/annotations...` | See `review-annotations`. |

### `GET /api/maps`
- `world`: `size` 128 (ADTs), `minZoom` 0, `maxZoom` 8, `tileSize` 512, `importedAt` (newest import of any map, or `null`).
- `maps[]`: `id`, `internalName`, zoom range, `tileSize`, ADT bounds, `importedAt`, `worldX` and `worldY` (`null` for a
  map imported before the world layout existed).

### `GET /api/layers/:layer?map=:mapId`
- `layer` MUST be one of `services`, `flights`, `mobs`. Any other value returns `400`.
- `map` MUST be an integer map id. Otherwise `400`.
- Feature properties: `id`, `layer`, `kind`, `category`, `serviceKind`, `icon`, `label`, `sublabel`, `faction`, `rank`.
- Emits an OpenTelemetry span per request.

## Database

| Migration | Content |
|---|---|
| `000_extensions.sql` | Enables PostGIS. |
| `001_maps.sql` | `maps`: id, internal name, build, zoom range, tile size, ADT bounds, import time. |
| `002_world_offsets.sql` | Adds `world_x` and `world_y` to `maps`. |
| `003_annotations.sql` | Annotation tables (see `review-annotations`). |
| `004_map_points_and_npcs.sql` | `npcs` and `map_points` (below). |

### `npcs`
- `id integer PRIMARY KEY` (creature entry id from QuestieDB Forever).
- `name text NOT NULL`, `subname text`, `faction text` (`alliance | horde | neutral`).
- `category text NOT NULL` (`service | flight_master | normal | elite | rare | rare_elite | boss`).
- `service_kind text` (`vendor | repair | innkeeper | banker | auctioneer | stable | class_trainer | prof_trainer | spirit | mailbox`, or `NULL`).
- `rank integer NOT NULL DEFAULT 0` (0 normal, 1 elite, 2 rare elite, 3 boss, 4 rare).
- `npc_flags bigint NOT NULL DEFAULT 0`.

### `map_points`
- `id bigserial PRIMARY KEY`.
- `layer text NOT NULL`, `kind text NOT NULL`, `icon text NOT NULL` (icon key).
- `map_id integer NOT NULL REFERENCES maps(id)`, `npc_id integer REFERENCES npcs(id)`.
- `label text NOT NULL`, `sublabel text`, `meta jsonb NOT NULL DEFAULT '{}'`.
- `geom geometry(Point, 4326) NOT NULL`, with a spatial index, and an index on `(layer, map_id)`.

Rows exist only after `wowmap-import npcs` has run.
