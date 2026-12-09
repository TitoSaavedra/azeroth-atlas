# Capability: client-import

## Purpose
Read the local WoW Forever client once, read-only, and write the app's data: tile files on disk and rows in Postgres.
The runtime never reads the game.

## Source and access
- The install is `G:\BattleNet\World of Warcraft\_forever_` (product `wowf`), mounted read-only at `/wow`.
- The importer MUST NOT write to the install and MUST NOT export data back to the client.
- Every file name resolves through the community listfile, cached once in `/cache`, never committed.
- Only WoW Forever data is used. Assets from any other client are forbidden.

## Importer (current implementation: Python)
- Package `wowread` (format readers) and package `wowmap_import` (stages and CLI). Dependencies: NumPy, Pillow,
  psycopg, zstandard, OpenTelemetry API and SDK.
- CLI: `wowmap-import` with subcommands `terrain`, `liquids`, `dem`, `buildings`, `foliage`, `foliage-repack`, `npcs`.
- Map selection: `--map-id N` or `--all`. `--no-db` skips the database rows.
- Logs: see `import-observability`.

## Supported maps and world layout

| Map id | Internal name | Continent | `world_x`, `world_y` |
|---|---|---|---|
| 0 | `azeroth` | Eastern Kingdoms | layout table in the importer |
| 1 | `kalimdor` | Kalimdor | layout table in the importer |
| 2991 | `zephras` | Zephras Isle (ADT 25..33, 22..29) | 36, 17 |

- World grid: 128 x 128 ADT cells. An ADT `(x, y)` of a map lands on cell `(x + world_x, y + world_y)`.
- Continents MUST NOT overlap. The importer fails when they do.
- Excluded from every stage: GM Island (`kalimdor`, ADTs 0..2 x 0..2) and Gillijim's Isle (`azeroth`, ADTs 25..27 x 56..57).

## Format readers (`wowread`)
- Archive entries: a 30-byte local header with BLTE at +30 (index size includes the header), or BLTE at the index offset.
  The magic at the offset selects the layout. Anything else is a format error naming the archive and offset.
- BLTE modes N and Z are decoded. Encrypted blocks (E) are logged as `warn` and skipped.
- DB2: maps, areas, taxi nodes and paths.
- ADT root: `MCNK` headers (`0x70`), `MCVT` heights, `MCNK.holes` (8 x 8 at `0x14` when `flags & 0x10000`, else 4 x 4 at `0x3C`),
  `MH2O` liquids (128 x 128 cells per ADT, instance rectangles and exists bitmaps honoured).
- `_tex0.adt`: `MDID` diffuse BLP ids, `MCLY`, `MCAL` (uncompressed or RLE alpha).
- `_obj0.adt`: `MDDF` (36-byte entries, `MDDF_FLAG_USE_FILEDATAID` `0x0040`) and `MODF` (64-byte entries, flag `0x0008`).
- WMO root and groups: `MOHD`, `MOMT`, `MOGI`, `GFID`, `MOGP`, `MOVT`, `MOTV`, `MOVI`, `MOPY`/`MPY2`/`MOBA`, `MLIQ`.
- M2: `MD21` with `MD20` header, `SFID`, `TXID`, `LDV1`, `.skin` files (`SKIN`).
- Format quirks are recorded in `.me/research/wowread-format-probes/findings.md` and `.me/research/blte-magic-failures/findings.md`.

## World pyramid (`/tiles/world/{z}/{x}/{y}.webp`)
- 512 px tiles, z0 to z8, WebP with alpha. Tiles without data are not written.
- Each ADT is baked at 1024 x 1024 from `_tex0.adt` (diffuse layers, `MCAL` alpha, `MCNR` normals, `MCCV` tint). When `_tex0.adt`
  is missing or fails, the 512 px minimap (WDT `MAID`, entry `Y*64 + X`) is upscaled to 1024 x 1024.
- `MCNK.holes` cells are set to alpha 0 in HD tiles.
- Verified liquid types (`TRANSPARENT_LIQUID_TYPES`) are transparent. Unlisted types stay opaque.
- Zephras (`mccv_void_fade` `(0.15, 0.6)`) fades its dark `MCCV` outer rim; other maps use no fade.
- Edge colour is bled into transparent pixels before WebP encoding.
- z8 holds one ADT per 2 x 2 tiles. z7 to z0 merge 2 x 2 children.
- Re-importing a map rewrites its z8 tiles and the parents it touches (z7 to z0), reading other maps' tiles from disk.
- The legacy `/tiles/terrain/{mapId}/...` pyramid is removed when present.

## Liquids map (`/tiles/world/liquids.png`)
- 2048 x 2048 RGB PNG (16 x 16 px per ADT).
- `R` = category: `0` ocean, `42` still lake, `85` river, `128` swamp, `170` lava, `212` fel/slime, `255` tar.
- `G`, `B` = downhill flow vector from `MH2O` heights, centred on `128`.

## Terrain-RGB DEM (`/tiles/dem/{z}/{x}/{y}.png`)
- Lossless 512 x 512 RGB PNG, z0 to z7, on the shared 128 x 128 grid.
- Encoding: `height_yards = -10000.0 + (R*65536 + G*256 + B) * 0.1`. Clamp to `[-10000.0, 1667721.5]`; quantise to 0.1 yard.
- z7: `parse_root_heights` gives 1024 x 1024 float32 yards; holes become 0.0; `min_terrain_z` is subtracted when set;
  negative heights clamp to 0.0; 2 x 2 box average in height space.
- z6 to z0: merge 2 x 2 children in height space, then re-encode. Missing child quadrants count as 0.0.
- Empty ocean tiles are not written.

## Buildings (`/tiles/3d`)
- Per world cell: `{wx}_{wy}.wmb`, format `WMB2` version 2:
  - header `<4sIII`: magic `WMB2`, version 2, vertex count, batch count (16 bytes);
  - batch table, 12 bytes per batch `<III`: `texture_fdid` (0 = untextured), `first_vertex`, `vertex_count` (multiple of 3);
  - vertices, 28 bytes each: `float32 x_norm, y_norm, z_yards, u, v`; `int8 nx, ny, nz, pad`; `uint8 r, g, b, pad`.
- Textures: `/tiles/3d/tex/{fdid}.webp`, RGB, longest side at most 512 px, quality 80. Missing textures fall back to `texture_fdid = 0` and grey `(152, 148, 140)`.
- Chunks: `pack_wmb_4x4_chunks` groups tiles into 4 x 4 ADT blocks `chunk_{cx}_{cy}.wmb` (WMB2 v2), merging batches by texture.
- `index.json`: `{ "version": 2, "tiles": [{ wx, wy, file, triangles, bytes }], "chunks": [{ cx, cy, wxMin, wyMin, wxMax, wyMax, file, triangles, bytes }] }`.
- Selection rules: M2 placements with alpha textures matching the foliage classifier are omitted from `WMB2` (see foliage).
- M2 placements below `4.5` yards extent are skipped. Height compensation: `z > anchor_z` becomes `anchor_z + (z - anchor_z) / 0.55`
  for M2 placements and WMOs under 250 yards.
- Cross-ADT deduplication of `MODF` and `MDDF` entries by `unique_id`.
- Simplification: `LOD1`/`LOD2` group assets when present; otherwise grid clustering at 1.0 yard (UV-preserving) for meshes over 200 triangles.
- `MLIQ` city liquids are untextured and coloured by `MOGP.liquid_type`.
- The `buildings` summary records `unique_wmos`, `wmo_groups`, `mddf_entries`, `unique_m2s`, `m2_skipped_small`,
  `m2_errors`, `triangles_in`, `triangles_out`, `wmb_tiles_written`, `total_bytes`, `textures_written`.

## Foliage (`/tiles/foliage`)
- Census: M2 files under vegetation paths, with alpha textures, that pass the path classifier (lamps, banners and crates are rejected).
- Instance tiles `{wx}_{wy}.wti`, format `WTI1`: 64-byte header (version, ADT coordinates, f64 tile centre, instance count,
  species-table and draw-group offsets); 28-byte `TreeInstance` (`float32 rtc[3]`, `uint16 yaw`, `uint16 species`, `float32 scale`,
  `uint16 seed`, `uint8 flags`, `int8 lodBias`, `uint32 reserved`); species table 16 bytes; draw group 12 bytes.
- Species index `foliage/index.json`: per species `fdid`, `hash`, `path`, `page`, `layerBase`, `viewsPerSide`, `tileSize`,
  triangle count, `extentYards`, `heightYards`, `radiusYards`, `centerZYards`, `halfExtentYards`, `hasMeshes`.
- Impostor atlases: one species per page. Each species occupies 256 layers (16 x 16 views). Pages are KTX2 UASTC 2D arrays with 8 mip levels and per-level Zstd supercompression (`"supercompression": "zstd"` in `foliage/index.json`, `maxLayers` 256).
- Page files: `foliage/pages-z/{page:04d}_{albedo,surface}.ktx2`. The current volume holds 426 pages, one per species.
- `wowmap-import foliage-repack` Zstd-compresses the pages losslessly into `foliage/pages-z/` and remaps `foliage/index.json` and the tiles. Bakes write one species per page by default.
- Impostor baker: headless moderngl render, two MRT attachments plus depth, alpha test 0.5, log2 edge dilation,
  alpha-weighted mips, per-vertex ambient occlusion from 12 cosine rays (trimesh with embreex). Card normals are stored
  with `Z >= 0` in the RG channels as `nCard.xy * 0.5 + 0.5`.
- Near meshes: `foliage/species/{index}.wmesh` (`WMSH` v1: 32-byte header, 28-byte vertices, `uint16` or `uint32` indices)
  and `foliage/species/{index}.webp` (atlas, longest side at most 512 px).
- Textures per species: up to 16 (atlas grid `ceil(sqrt(n))`); more is an unbakeable species, logged as a warning.
- Installed-variant resolution: the reader falls back to any installed locale or resolution variant.
- `wowmap-import foliage` options: `--map-id | --all`, `--no-db`, `--limit`, `--views` (default `8`), `--tile-size`,
  `--max-layers`, `--atlas | --no-atlas`, `--meshes | --no-meshes`, `--meshes-only`, `--workers`.
- `WMB2` building tiles never include foliage placements.

## Services and NPCs
- `wowmap-import npcs` reads QuestieDB Forever (`QuestieDB_Forever.toc`, CBOR and base64) read-only.
- Maps `npcFlags` and the OpenMap rules to `(category, service_kind, icon)`.
- Upserts `npcs` and `map_points` (`layer` `services` and `flights`) into Postgres.
- Converts icon textures (`Interface\Minimap\Tracking\*`, `ObjectIcons`, `Media/Textures/*`) to PNG under the local assets volume, never committed.

## Map rows
- After a run with no failed tiles, the importer upserts the map's `maps` row (id, internal name, build, zoom range, tile size,
  ADT bounds, `world_x`, `world_y`, import time). A run with failed tiles does not write the row.
- `buildings` without `--no-db` touches `maps.imported_at` for each baked map, so cache-busted URLs change.

## Scenarios
- **Given** the client is mounted and the database is up, **when** `mise run import` runs, **then** every supported map is
  written to the world pyramid, the liquids map and the `maps` rows.
- **Given** a map was imported, **when** it is imported again, **then** its z8 tiles and touched parents are overwritten and other maps are kept.
- **Given** an ADT with verified `MH2O` liquids, **when** its HD tile is baked, **then** those cells are transparent and encoded in `liquids.png`.
- **Given** an ADT with `MCNK` heights, **when** `wowmap-import dem` runs, **then** Terrain-RGB tiles are written and merged up to z0 without carry errors.

## Tests
- Unit tests use synthetic bytes built in code. No game file is committed.
