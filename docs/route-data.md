# Route data formats

Owner: `crates/routedata` (pure bytes in, bytes out). All files are game-derived and stay local.

## Layout under `TILES_DIR/route/v1/`

| Path                         | Content                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `index.json`                 | route index (section 4)                                                           |
| `index.prev.json`            | index of the previous generation, byte for byte                                   |
| `snapshot-{h}.json`          | route snapshot (section 3)                                                        |
| `areas/{mapId}-{h}.warg`     | `WARG` v1 area grid of one map (section 2)                                        |
| `.lock`                      | text: the `trace_id` of the writer                                                |

`{h}` is the first 16 lowercase hex characters of the SHA-256 of the file bytes. Readers verify the full `sha256` of
each file once per generation.

**Generation rule.** The generation id is the first 16 lowercase hex characters of the SHA-256 of the bytes that
`routedata::index::generation_input` returns: the ASCII lines `wowmap-route-generation 1`, `snapshot <sha256>`, one
`area <mapId> <sha256>` per grid sorted by map id, and `curated <version> <revision>`, each ending in `\n`. The crate
hashes nothing; the caller computes the digests and compares the id.

**Repair rule.** A publish whose generation equals the current index's rewrites nothing when every named file holds
its exact bytes. When a named file is missing or differs, the publish rewrites only those files and the index, leaves
`index.prev.json` as it is, and collects orphans while keeping the files named by `index.json` and `index.prev.json`.

## 1. Curated file

`data/routing/transports.json`, written by hand, `format` `wowmap-transports`, `version` 1. The normative field table
is `FIELD_RULES` in `crates/routedata/src/curated.rs`, mirrored by `docs/schemas/transports.v1.schema.json`; a test
keeps both in sync. `routedata::curated::parse` is the only reader and reports every problem with a JSON Pointer.

| Key                | Rule                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `$schema`          | optional string                                                                                   |
| `format`, `version` | `"wowmap-transports"`, `1`                                                                       |
| `revision`         | integer 1 to 2147483647, raised on every edit                                                     |
| `build`            | optional string, 1 to 64 characters                                                               |
| `constants`        | six `{ value, isEstimated }` objects: `flightSpeedYdS`, `hearthstoneCastS`, `boardS`, `alightS`, `flightConnectS`, `remountS` |
| `routes[]`         | `key` (kebab-case, unique), `kind`, `names {en, es}`, `faction`, `fare {copper, isEstimated}`, `minLevel`, `taxiPathId`, `stops[]` (at least 2), `hops[]` (at least 1; ends name stops of the route, no self hop, no repeated pair) |
| `elevators[]`      | `linkId` (unique, not retired), `key`, `names`, `mapId`, `bottom`, `top`, `radiusYd`, `bidirectional`, `rideS`, `waitS`, `endsSource`; rise at least 1 yd, horizontal distance at most 4 yd |
| `retiredLinkIds[]` | ids that no elevator may use again                                                                |
| `taxiNodeFaction[]`| `{ nodeId, faction }` overrides                                                                   |
| `areaLevels[]`     | `{ areaId, minLevel, maxLevel, isEstimated }` overrides                                           |
| `areaHubs[]`       | `{ areaId, hubFaction }` overrides                                                                |

An example is `crates/routedata/tests/fixtures/transports.example.json`.

## 2. `WARG` v1 area grid

Little-endian, no padding, no generation field. One `u32` per terrain chunk (16 x 16 per ADT) inside a box of ADTs of
one map.

| Offset | Type             | Field        | Rule                                                                 |
| ------ | ---------------- | ------------ | -------------------------------------------------------------------- |
| 0      | `[u8; 4]`        | magic        | `"WARG"`                                                             |
| 4      | `u32`            | version      | 1; another value is `GridError::UnsupportedVersion`                  |
| 8      | `u32`            | `map_id`     |                                                                      |
| 12     | `u16`            | `adt_min_x`  | 0 to 63                                                              |
| 14     | `u16`            | `adt_min_y`  | 0 to 63                                                              |
| 16     | `u16`            | `adt_cols`   | 1 to 64, `adt_min_x + adt_cols <= 64`                                |
| 18     | `u16`            | `adt_rows`   | 1 to 64, `adt_min_y + adt_rows <= 64`                                |
| 20     | `u32`            | `cell_count` | `adt_cols * 16 * adt_rows * 16`; another value is `GridError::Size`  |
| 24     | `u32`            | reserved     | 0; another value is `GridError::Size`                                |
| 28     | `u32[cell_count]`| cells        | see below                                                            |

Cells are row-major from the north-west chunk of the box. Chunk `(index_x, index_y)` of ADT `(ax, ay)` is at row
`(ay - adt_min_y) * 16 + index_y` and column `(ax - adt_min_x) * 16 + index_x`, index `row * adt_cols * 16 + column`.
The value is the `MCNK` area id, or `0xFFFFFFFF` (`NO_ADT`) where no ADT exists or it could not be read. The file size
is exactly `28 + 4 * cell_count`; another size is `GridError::Size`. A full 64 x 64 box is the largest grid (about
4 MiB).

World position to cell (part 00 Table 2.1): `TILE_YD = 1600 / 3`, `CHUNK_YD = TILE_YD / 16`,
`HALF_MAP_YD = 32 * TILE_YD`. Global chunk column `floor((HALF_MAP_YD - y) / CHUNK_YD)` and row
`floor((HALF_MAP_YD - x) / CHUNK_YD)`, minus the box origin. A cell owns its west and north edges.

## 3. Route snapshot

`snapshot-{h}.json`: UTF-8 JSON with camelCase keys, `format` `wowmap-route-snapshot`, `version` 1. Canonical bytes
(`Snapshot::to_canonical_bytes`): keys in ascending byte order, no whitespace, no trailing newline, arrays sorted as
below, coordinates, lengths and times rounded to 0.001. Equal content gives equal bytes. The golden file is
`crates/routedata/tests/fixtures/snapshot.example.json`.

| Key                                     | Shape                                                                                          |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `format`, `version`                     | `"wowmap-route-snapshot"`, `1`                                                                 |
| `build`, `curatedVersion`, `curatedRevision` | string, numbers                                                                           |
| `units`                                 | `costCopperPerUnit`, `delaySecondsPerUnit`, `unitsVerified`                                    |
| `constants`                             | the six `{ value, isEstimated }` objects of the curated file                                   |
| `taxiNodes[]`                           | sorted by `id`: `id`, `mapId`, `name`, `x`, `y`, `z`, `rawFlags`, `factionMask` 0 to 3, `factionSource` `client` / `curated` / `none`, `onGrid` |
| `taxiPaths[]`                           | sorted by `id`: `id`, `from`, `to` (node ids), `costCopper`, `fareIsEstimated`, `lengthYd`, `stopDelayS`, `delayIsEstimated`, `points` (at least 2 arrays `[mapId, x, y, z, flags, delayS]`) |
| `droppedTaxiPathIds[]`, `encryptedAreaIds[]` | sorted, unique                                                                            |
| `areas[]`                               | sorted by `id`: `id`, `mapId`, `parentId`, `name`, `factionGroupMask`, `flags` (two numbers), `minLevel`, `maxLevel`, `levelSource` (`curated`, `content_tuning_area`, `content_tuning_uimap`, `exploration_level`, `questie_npcs`, `none`), `levelIsEstimated`, `levelFromAreaId`, `hubFaction` (`alliance`, `horde`, null), `hubSource` (`faction_mask`, `curated`, `none`), `hubFromAreaId`, `isSanctuary` |
| `transportRoutes[]`                     | sorted by `key`: `key`, `kind`, `names`, `faction`, `fareCopper`, `fareIsEstimated`, `minLevel`, `taxiPathId`, `stops[]` (`key`, `names`, `mapId`, `x`, `y`, `z`, `boardRadiusYd`, `onGrid`), `hops[]` (`from`, `to`, `rideS`, `rideIsEstimated`, `waitS`, `waitIsEstimated`) |
| `elevators[]`                           | sorted by `linkId`: `linkId`, `key`, `geometryHash` (16 lowercase hex), `names`, `mapId`, `bottom`, `top`, `radiusYd`, `bidirectional`, `rideS`, `rideIsEstimated`, `waitS`, `waitIsEstimated` |
| `summary`                               | counts: `taxiNodes`, `taxiNodesWithoutFaction`, `taxiPaths`, `taxiPathsDropped`, `areas`, `areasEncrypted`, `areasByLevelSource` (level source to count), `hubsAlliance`, `hubsHorde`, `transportRoutes`, `elevators`, `adtsGridded`, `adtsUnreadable` |

`Snapshot::parse` is strict: an unknown key is `UnknownField`, so a format change needs a version bump. It also
rejects unsorted arrays, repeated ids and keys, and unresolved references (path ends to taxi nodes, hop ends to stops
of the same route). Every problem is returned with its JSON Pointer.

## 4. Route index

`index.json`: `{ "version": 1, "format": "wowmap-route-data", "generation": <16 hex>, "build", "curatedVersion",
"curatedRevision", "snapshot": { "file", "bytes", "sha256" }, "areas": [ { "mapId", "file", "bytes", "sha256",
"cells" } ] }`. Canonical bytes (`RouteIndex::to_canonical_bytes`): keys ascending, no whitespace, one trailing `\n`.

`RouteIndex::parse` checks `version` 1 and `format` exact, `generation` 16 lowercase hex, `sha256` 64 lowercase hex,
each `file` equal to the name its `sha256` gives (`snapshot-{h}.json`, `areas/{mapId}-{h}.warg`, so no path leaves
`route/v1/`), and `areas[]` ascending and unique by `mapId`. It does not recompute the generation: that needs a hash.
`RouteData::assemble` then checks equal `build`, `curatedVersion` and `curatedRevision` in index and snapshot, and one
grid per index entry with equal map id and `cells`.
