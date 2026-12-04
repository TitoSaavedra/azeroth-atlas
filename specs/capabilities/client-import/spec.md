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
- Supported maps: 0 (`azeroth`, Eastern Kingdoms), 1 (`kalimdor`, Kalimdor), and 2991 (`zephras`, Zephras Isle / Isla
  Zephras, 72 ADTs).
- **World layout:** a layout table in the importer gives each map an integer world offset in ADTs (`world_x`,
  `world_y`). A continent's ADT (x, y) lands on world cell (x + world_x, y + world_y) of a 128 × 128 world grid.
  - The layout is ours. It places the real continental landmasses of Kalimdor (west) and the Eastern Kingdoms (east)
    centred on the 128 × 128 world grid with a central Mare Magnum sea channel of 26 ADTs between them, and places
    Zephras Isle (`map_id = 2991`, `world_x = 36, world_y = 17`, ADT `25..33, 22..29`) in the upper-centre Mare Magnum
    at world cells `x = 61..69, y = 39..46` without overlapping either continent or The Maelstrom.
  - **Debug / removed island exclusion:** the importer explicitly excludes debug and cut islands during terrain import
    — **GM Island** (`kalimdor`, ADTs `0..2, 0..2`) and **Gillijim's Isle** (`azeroth`, ADTs `25..27, 56..57`) — so
    they are neither imported into the world pyramid nor allowed to skew continent framing.
  - Continents and islands must never overlap. The importer checks this and fails loudly if they do.
- **World tiles:** `/tiles/world/{z}/{x}/{y}.webp`, 512 px, full pyramid `z0..z8` stored locally.
  - Each ADT is baked at Full HD (`1024 × 1024` px, 1:1 with the `16 × 64` `MCAL` splat grid) from `_tex0.adt`
    (`MDID` diffuse BLPs resolved to their locally indexed CASC variant with specular alpha discarded, `MCLY`, and
    `MCAL` uncompressed 8-bit or RLE alpha) shaded with root `.adt` `MCNR` directional normals and `MCCV` vertex
    tinting, falling back to the `512 × 512` minimap upscaled to `1024 × 1024` (from WDT `MAID`, entry `Y*64 + X`,
    the 8th FileDataID) if `_tex0.adt` is absent or fails.
  - **Coast edge fading and WebP bleed:**
    - `Placement` carries an optional per-map `mccv_void_fade` smoothstep range (`(0.15, 0.6)` for map `2991` / Zephras
      Isle, `None` for maps `0` and `1`), flood-filled (`4`-connected) from transparent void and outer ADT border
      pixels (`MCCV` Rec.709 luminance `< 0.6`) so dark interior terrain on continents and islands is preserved while
      Zephras' dark `MCCV` outer rim fades cleanly to transparent.
    - A void-connected soft RGB ramp (`4..16`) replaces the hard `<= 4` void-black cut, eliminating salt-and-pepper
      speckle along coastlines.
    - Before WebP encoding (`_save_webp`), edge RGB colour is bled into transparent (`alpha = 0`) pixels so YUV 4:2:0
      compression does not introduce dark chroma fringes along transparent borders.
  - At `z8`, each world cell (one ADT) spans `2 × 2` tiles (`512 × 512` px each, `256 × 256` tiles across the world).
  - `z7` to `z0` merge `2 × 2` tiles (at `z7`, one tile is one ADT; `z0` is the whole world), keeping all resolutions
    on disk and preserving the alpha channel (WebP with alpha). Tiles with no data are not written.
  - Importing a map rewrites its `z8` tiles, then rebuilds only the parents (`z7..z0`) it touched, reading any other
    map's `z8` tiles already on disk. One continent can be re-imported without losing the other.
  - The legacy per-map `/tiles/terrain/{mapId}/...` pyramid is removed by the importer if present.
- **Liquid transparency (`MH2O`) & category/flow map:**
  - **Liquid parsing (`wowread`):** the `MH2O` chunk of each ADT root file is parsed into a 128 × 128 cell map (one cell
    per 1/16 of an ADT, which is 8 × 8 per map chunk). Each cell holds the liquid type id of the instance that covers it,
    or "no liquid". The parser honours instance rectangles and exists bitmaps, and it only parses bytes.
  - **Transparency & category mask (importer):** on every `1024 × 1024` Full HD ADT prior to splitting into `z8` tiles,
    all verified `LiquidType.db2` liquids become transparent so the WebGL shader underneath renders and animates them.
    The cell map is upscaled to 512 px and blurred by 2 px, so the coast fades. Only the verified types in
    `TRANSPARENT_LIQUID_TYPES` are transparent: water/ocean (`1250`, `1338–1340`, etc.), swamp/muddy water, magma/lava
    (`7`, `1267`, etc.), fel/slime, and tar (`1284`, Tar Pits); unlisted/unknown types stay opaque. ADTs without `MH2O`
    stay opaque, except straight edge strips on ocean ADTs lacking `MH2O` which the importer cleans to transparent;
    missing ADTs stay absent (transparent).
  - **Compact liquid category & river-flow map (`/tiles/world/liquids.png`):** the importer generates a single
    `2048 × 2048` RGB PNG covering the whole `128 × 128` world grid (16 × 16 px per ADT). The red channel (`R`) encodes
    7 discrete liquid categories (`0` = ocean, `42` = still lake, `85` = river, `128` = swamp/muddy, `170` = lava/magma,
    `212` = fel/slime, `255` = tar/brea), and `G`/`B` encode the real downhill river flow vector derived from `MH2O`
    heights (centred at `128, 128` for zero flow).
- **Terrain-RGB DEM pyramid (`/tiles/dem/{z}/{x}/{y}.png`):**
  - The importer bakes lossless 512 × 512 px RGB PNG elevation tiles (`z0..z7`) on the shared `128 × 128` world grid under `TILES_DIR/dem/{z}/{x}/{y}.png`.
  - **Encoding:** Mapbox Terrain-RGB (`height_yards = -10000.0 + (R * 65536 + G * 256 + B) * 0.1`). Values are clamped to `[-10000.0, 1667721.5]` yards, rounded to `0.1`-yard steps (`int(round((height + 10000.0) * 10.0))`), and packed into 8-bit `R, G, B` channels (`0.0` yards encodes as `(1, 134, 160)`).
  - **Base zoom (`z7`):** for each non-excluded ADT of a map, `parse_root_heights(root_bytes)` extracts the `1024 × 1024` `float32` height grid (in yards) from `MCNK` headers (`0x70`) and `MCVT` offsets, subtracts `placement.min_terrain_z` when set (so elevated island maps such as Isla Zephras meet the sea smoothly at `0.0` yards), clamps negative seabed depths to sea level (`>= 0.0` yards) so ocean ADTs stay flush with missing `204` ocean tiles, and downsamples it with 2 × 2 box averaging in height-space to a single `512 × 512` `z7` tile at `(x + world_x, y + world_y)`.
  - **Parent pyramid (`z6..z0`):** each parent tile merges its 2 × 2 child quadrant tiles (`256 × 256` each) via height-space decoding -> bilinear/average downsample -> Terrain-RGB re-encoding (never RGB channel averaging, which would corrupt 24-bit fixed-point carries across `R/G/B` boundaries). Missing child quadrants (open ocean) default to `0.0` yards sea level during merging.
  - **Omitted empty ocean tiles:** ADTs/world cells without terrain data are not written as files; partial re-imports of one map overwrite its `z7` tiles and rebuild only touched ancestors (`z6..z0`), reading existing sibling map `z7` tiles on disk.
  - **CLI & prototype scope:** `wowmap-import dem (--map-id N | --all) [--no-db]` bakes DEM tiles standalone (and DEM baking can also run during `terrain`), initially targeting **map `0` (Eastern Kingdoms)** for Phase 1b validation.
  - **Telemetry & unit tests:** DEM tile counts (`dem_tiles_written`, `dem_pyramid_written`, errors/skips) are logged with `trace_id`/`span_id`; unit tests cover Terrain-RGB encode/decode round-trips, carry-safe parent merging, and `parse_root_heights` -> `z7` tile output using synthetic bytes only.
- CLI: `wowmap-import terrain --map-id <id>` imports one map; `--all` imports every supported map. `wowmap-import dem (--map-id <id> | --all) [--no-db]` bakes Terrain-RGB DEM tiles.
- After a run with no failed tiles, the importer upserts the map's row in `maps` (id, internal name, build, zoom
  range, tile size, ADT bounds, `world_x`, `world_y`, import time). If any tile failed, the row is not written.
- Logs are JSON with `trace_id` and `span_id`, the start, end and duration of each step, and the tile counts. Absolute
  paths are redacted only on path boundaries. The import also logs, per run: ADTs with liquid, ADTs without, liquid
  cells, transparent cells, cells per liquid type id, and liquid read errors (each one is a warning, the tile stays
  opaque).

## Behavior / scenarios
- **Given** the client is mounted and the DB is up, **when** `mise run import` runs, **then** all supported maps
  (Eastern Kingdoms, Kalimdor, Zephras Isle) are baked into the `/tiles/world/{z}/{x}/{y}.webp` (`z0..z8`) pyramid and
  `/tiles/world/liquids.png`, and each `maps` row carries the client build and its `world_x`/`world_y` offset.
- **Given** an import already ran, **when** it runs again (for `--all` or a single `--map-id`), **then** its `z8` tiles
  and touched parents (`z7..z0`) are overwritten and the `maps` row is updated, with no duplicates and without losing
  other maps already on disk.
- **Given** an ADT has verified `MH2O` liquids, **when** the importer bakes its Full HD tile, **then** verified liquid
  cells become transparent with soft coast edges and are encoded into `/tiles/world/liquids.png` with downhill river
  flow vectors.
- **Given** an ADT root file has `MCNK`/`MCVT` terrain heights, **when** `wowmap-import dem` runs (for `--map-id` or `--all`),
  **then** lossless `512 × 512` Mapbox Terrain-RGB PNG tiles are written to `/tiles/dem/7/{x}/{y}.png` and merged in
  height-space up through `z6..z0` without corrupting 24-bit `R/G/B` carries, omitting empty ocean tiles.

## Notes
- Format quirks found on the real client are in `.me/research/wowread-format-probes/findings.md` and
  `.me/research/blte-magic-failures/findings.md`.
- Unit tests use synthetic bytes only (`importer/tests/`).
