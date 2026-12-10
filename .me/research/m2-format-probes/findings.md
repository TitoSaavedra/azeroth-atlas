# Format probes for the navmesh baker and route planner (milestone 2)

Read-only probes that check, on the local client, the file-format rules the milestone 2 designs depend on. They print
counts and histograms only. No game file content is stored here.

## Files

- `scripts/probe_common.py`: storage access, sampling, JSON output shared by the probes.
- `scripts/probe_tables.py`: client tables (WDC5 headers, sections, encryption, column decode, flight-table links).
- `scripts/probe_terrain.py`: terrain tiles (chunk flags, holes, liquid instances, building and doodad placements).
- `scripts/probe_models.py`: M2 collision blocks, WMO group face attributes, WMO root doodad chunks.
- `scripts/summarize.py`: turns the three result files into one Markdown summary.
- `scripts/selftest.py`: synthetic-input tests of the parsers (13 tests, 110 checks).

## Run commands

The probes import the importer's `wowread` package and run in the importer container, where the client is mounted
read-only at `/wow`. Docker Desktop on the development PC hangs on a bind mount outside its shared folders, so the
scripts and a copy of `importer/src/wowread` are staged under the already shared log folder (`/logs` in the container).

```bash
mkdir -p .me/logs/m2-probes/scripts .me/logs/m2-probes/src .me/logs/m2-probes/out
cp .me/research/m2-format-probes/scripts/probe_*.py .me/logs/m2-probes/scripts/
cp -r importer/src/wowread .me/logs/m2-probes/src/
docker compose run --rm --no-deps --entrypoint python -e PYTHONPATH=/logs/m2-probes/src importer /logs/m2-probes/scripts/probe_tables.py /wow --out /logs/m2-probes/out/tables.json
docker compose run --rm --no-deps --entrypoint python -e PYTHONPATH=/logs/m2-probes/src importer /logs/m2-probes/scripts/probe_terrain.py /wow --out /logs/m2-probes/out/terrain.json --limit 400
docker compose run --rm --no-deps --entrypoint python -e PYTHONPATH=/logs/m2-probes/src importer /logs/m2-probes/scripts/probe_models.py /wow --out /logs/m2-probes/out/models.json
python .me/research/m2-format-probes/scripts/summarize.py .me/logs/m2-probes/out
```

## Results (client build 1.60.1.71346)

### Client tables

| Table | Rows | Sections | State |
|---|---|---|---|
| TaxiNodes | 101 | 1 | complete, every row decoded |
| TaxiPath | 328 | 1 | complete, every row decoded |
| TaxiPathNode | 10965 | 1 | complete, every row decoded |
| AreaTable | 1421 | 4 | cut at an encrypted section, 1375 rows decoded |
| Map | 81 | 3 | cut at an encrypted section |
| GameObjectDisplayInfo | 3260 | 3 | cut at an encrypted section |
| ContentTuning, TransportAnimation, GameObjects, Faction, FactionTemplate, LiquidType | 104, 1016, 1526, 252, 441, 57 | 1 each | complete |
| WorldSafeLocs | - | - | not resolvable locally |

- All 12 readable tables are WDC5 and their layout hashes match the WoWDBDefs definitions used by the design scouts.
- Flight-table links: 0 path nodes point at a missing path; 327 of 328 paths have nodes (3 to 230 nodes per path);
  14 paths have a from-node and 13 a to-node that TaxiNodes does not hold.
- TaxiNodes `Flags` decodes (0x400 on 99 of 101 rows; faction bits 0x1 and 0x2 on 43 and 42 rows) and `ContinentID`
  decodes (4 distinct values).
- The Python reader does not decode common-data columns or the 2-bit `Facing` column of TaxiNodes.

### Terrain (400 tiles over 8 maps, 102400 chunks)

- Holes: the high-resolution flag `0x10000` is set on every chunk; the low-resolution field is zero on every chunk;
  12500 chunks have high-resolution holes.
- Chunk flag `0x2` (impassable) is set on 857 chunks.
- Liquids: 39099 instances, every one a full 8x8 rectangle; 5075 carry an 8-byte exists bitmap, the rest none. A
  rectangle-relative and a chunk-absolute bitmap rule give the same result on this client.
- Building placements: 1173 records, flag `0x4` (has scale) set on every record, raw scale 307 to 3041 (1024 on 1137).
  "Scale only with flag 0x4" and "scale whenever non-zero" give the same result on this client.
- Doodad placements (40-tile sample): 7083 records, raw scale 102 to 33720.

### Models (40-tile sample: 150 M2, 109 WMO roots, 150 WMO groups)

- M2: collision indices, positions and normals at header offsets `0xD8`, `0xE0`, `0xE8` pass every structural check
  on 150 of 150 files (versions 272 and 274). 34 of 150 have no collision triangles.
- WMO groups: face attributes come from `MOPY` in 137 groups and from `MPY2` in 13. `MOVI`, `MOVT`, `MOBN` and `MOBR`
  are present in all 150. Face count equals the `MOVI` triangle count in every group.
- WMO collide rule: of 428398 faces, "flag 0x08, or 0x20 without 0x04" keeps 186164. Adding "or marker material
  (0xFF, 0xFFFF)" keeps the same 186164: every marker-material face (62361) already passes the first rule.
- WMO group liquid field: 0 without `MLIQ` in 127 groups, 15 without `MLIQ` in 18, 5 or 7 with `MLIQ` in 5.
- WMO roots: `MODS` and `MODD` in all 109; doodad names by file id (`MODI`) in 50, no doodads in 59. The header's
  doodad counts differ from the chunk sizes in 23 (definitions) and 45 (names) of 109 roots.

## What the results settle

- Flight data can be read from the client tables.
- A WDC5 reader for these tables needs common-data and pallet columns and must stop cleanly at an encrypted section.
- The WMO collide rule is "flag 0x08, or 0x20 without 0x04"; face attributes need both `MOPY` and `MPY2`.
- M2 collision offsets are confirmed locally.
- The liquid bitmap rule and the building scale rule cannot be told apart on this client: implement the format rule
  and cover the other case with a synthetic test.
