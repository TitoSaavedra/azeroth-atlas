# Capability: client-import

> LIVING truth: keep this current. Changes arrive as `specs/changes/<name>/spec-delta.md` and are merged here when
> the change is archived. This file always describes what the system does *now*.

## Purpose
Read the local WoW Forever client once, read-only, and turn it into the app's own data: map tiles on disk and rows in
Postgres. At runtime the app never touches the game.

## Requirements
- The WoW install is mounted read-only at `/wow`, and the importer never writes there.
- `wowread` is our own Python package, written from the wowdev.wiki docs, with no code copied from other tools. It
  depends only on the standard library, Pillow, and NumPy. It knows nothing about the importer, the database, logging
  or environment variables.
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
  - **`MCNK.holes` terrain cutout:** both 8 × 8 high-res (`0x14` when `flags & 0x10000`) and 4 × 4 low-res (`0x3C`) `MCNK.holes` masks are cut out to `alpha = 0` in HD terrain tiles (exposing recessed WMO structures and city canals/lava/slime underneath).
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
  - **Base zoom (`z7`):** for each non-excluded ADT of a map, `parse_root_heights(root_bytes)` extracts the `1024 × 1024` `float32` height grid (in yards) from `MCNK` headers (`0x70`) and `MCVT` offsets, drops `MCNK.holes` cells (8 × 8 high-res at `0x14` when `flags & 0x10000` and 4 × 4 low-res at `0x3C`) to `0.0` yards, subtracts `placement.min_terrain_z` when set (so elevated island maps such as Isla Zephras meet the sea smoothly at `0.0` yards), clamps negative seabed depths to sea level (`>= 0.0` yards) so ocean ADTs stay flush with missing `204` ocean tiles, and downsamples it with 2 × 2 box averaging in height-space to a single `512 × 512` `z7` tile at `(x + world_x, y + world_y)`.
  - **Parent pyramid (`z6..z0`):** each parent tile merges its 2 × 2 child quadrant tiles (`256 × 256` each) via height-space decoding -> bilinear/average downsample -> Terrain-RGB re-encoding (never RGB channel averaging, which would corrupt 24-bit fixed-point carries across `R/G/B` boundaries). Missing child quadrants (open ocean) default to `0.0` yards sea level during merging.
  - **Omitted empty ocean tiles:** ADTs/world cells without terrain data are not written as files; partial re-imports of one map overwrite its `z7` tiles and rebuild only touched ancestors (`z6..z0`), reading existing sibling map `z7` tiles on disk.
  - **CLI & prototype scope:** `wowmap-import dem (--map-id N | --all) [--no-db]` bakes DEM tiles standalone (and DEM baking can also run during `terrain`), initially targeting **map `0` (Eastern Kingdoms)** for Phase 1b validation.
  - **Telemetry & unit tests:** DEM tile counts (`dem_tiles_written`, `dem_pyramid_written`, errors/skips) are logged with `trace_id`/`span_id`; unit tests cover Terrain-RGB encode/decode round-trips, carry-safe parent merging, and `parse_root_heights` -> `z7` tile output using synthetic bytes only.
- **WMO and `_obj0.adt` parsing (`wowread/wmo.py`):**
  - `wowread/wmo.py` parses binary WMO placement and geometry chunks with `numpy` array outputs (`NDArray`) and zero database or importer dependencies:
    - `_obj0.adt` placements (`MODF` plus `MWMO`/`MWID` string tables): parses `MODF` entries (64 bytes each), supporting both `modf_use_filedataid` (`flags & 0x0008`, reading `name_id` directly as the WMO root FileDataID) and legacy `MWMO`/`MWID` filename lookup fallback when `0x0008` is clear, returning `unique_id`, FileDataID or normalized client path, position, rotation, and scale.
    - WMO root (`MOHD`, `MOMT`, `MOGI`, `GFID`): extracts material entries (`MOMT` diffuse texture FileDataIDs or names), group metadata (`MOGI` flags and bounding boxes), and optional LOD FileDataIDs (`GFID`, `numLod` × `group_count` entries).
    - WMO groups (`MOGP`): extracts vertex positions (`MOVT`), first-layer `(u, v)` texture coordinates (`MOTV`, zero-padded/defaulted when absent or shorter than `MOVT`), triangle index list (`MOVI`), per-triangle material info (`MOPY`, `MPY2`, or `MOBA` batches for LOD1–LOD3 groups), skipping collision-only faces (`0xFF` / `0xFFFF`), and optional `MLIQ` city liquid surfaces tagged with `MOGP.liquid_type` (`offset 52`, `uint32`). Each active `MLIQ` tile (`(flag & 0x0F) != 0x0F`) expands into two local triangles on the `533.33333 / 128` yard grid (`4.1666667` yd/cell), falling back to `MLIQ.base_z` for any zero/non-finite vertex height. All WMO groups (both `EXTERIOR`/`EXTERIOR_LIT` and `0x2000` outdoor city district/facade groups such as Stormwind, Ironforge, Dalaran, Stratholme, Booty Bay, and Blackrock) are included.
- **M2 and `_obj0.adt` `MDDF` parsing (`wowread/m2.py`):**
  - `wowread/m2.py` parses binary M2 placement and geometry files with `numpy` array outputs (`NDArray`) and zero database or importer dependencies:
    - `_obj0.adt` placements (`MDDF` plus optional `MMDX`/`MMID` string tables): parses `MDDF` entries (36 bytes each, `<II3f3fHH`), supporting `MDDF_FLAG_USE_FILEDATAID` (`flags & 0x0040`, reading `name_id` directly as the M2 FileDataID) and legacy `MMDX`/`MMID` filename lookup fallback when `0x0040` is clear, returning `unique_id`, FileDataID or normalized client path, `position`, `rotation_deg`, `scale` (`raw_scale / 1024.0`, defaulting to `1.0` when `0`), and `flags`.
    - Chunked `M2` (`MD21`, `SFID`, `TXID`, `LDV1`, with legacy raw `MD20` fallback): iterates forward 4-byte ASCII chunk headers (`<4sI`), parses the `MD20` header inside `MD21` (`nVertices`/`ofsVertices` at `0x3C` with 48-byte `M2Vertex` records, `nTextures`/`ofsTextures` at `0x50`, `nTexLookup`/`ofsTexLookup` at `0x80`, and `bounding_box` at `0xA0`), and extracts `SFID` skin FileDataIDs and `TXID` texture FileDataIDs.
    - `.skin` files (`SKIN` magic): parses `<11I` counts/offsets (`nVertices/ofsVertices`, `nIndices/ofsIndices`, `nSubmeshes/ofsSubmeshes`, `nBatches/ofsBatches`, `boneCountMax` at `0x2C`), 48-byte `M2SkinSection` submeshes (`<10H7f`), and 24-byte `M2Batch` entries (`<Bb11H`). Resolves triangle indices via `skin_vertices[skin_indices] + vertex_base` (where `vertex_base = boneCountMax` when `LDV1` is present and `0` otherwise) and maps each batch's `skinSectionIndex` triangles to diffuse texture FileDataID `TXID[tex_lookup[textureComboIndex]]` (or `0` when untextured/out of range).
    - `mddf_to_world_coords`: transforms local M2 vertices `(lx, ly, lz)` (`+Z` up) by `entry.scale`, swizzles to `(ly, lz, lx)`, applies `Ry(ry) @ Rx(rx) @ Rz(rz)`, translates by `entry.position`, and divides horizontal coordinates by `ADT_SIZE_YARDS` (`1600 / 3`).
- **Low-poly simplification, material coloring, WebP textures & world transform (`wowmap_import/buildings.py`):**
  - **Cross-ADT deduplication:** `_obj0.adt` `MODF` placements are deduplicated across all non-excluded ADTs of a map by `unique_id` so multi-ADT structures (such as Stormwind City) are simplified and baked once instead of once per overlapping ADT.
  - **Material diffuse colors & compact WebP textures:** each material's diffuse BLP texture is decoded once via `wowread.blp.decode_blp` using an in-memory cache keyed by `texture_fdid`:
    1. Reduces the image to its average `(r, g, b)` color (`uint8`) for instant per-vertex fallback while textures stream or when untextured.
    2. Exports `/tiles/3d/tex/{fdid}.webp` atomically (when not already written in the run, or when absent on disk, stored as legacy `RGBA`, or smaller than `min(512, max(source_w, source_h))`), always converting to `RGB` (dropping WoW's specular alpha channel so Pillow lossy WebP never zeroes `alpha == 0` pixels to black), resizing down with `LANCZOS` to at most `512px` on the longest side while preserving aspect ratio, and encoding as WebP (`quality=80`).
    Missing or unreadable textures fall back to `texture_fdid = 0` and neutral stone grey `(152, 148, 140)`.
  - **All-group inclusion & UV-preserving pure-NumPy low-poly simplification:** includes every WMO group in `MOGI` (so `0x2000` city districts/facades such as Stormwind Canals/Trade District/Mage Quarter/Old Town, Ironforge, Dalaran, Stratholme, Booty Bay, and Blackrock are never dropped, while the GPU depth buffer occludes closed interiors underneath roofs and terrain). For each group, when `GFID` provides a non-zero LOD1 or LOD2 FileDataID, that LOD group asset is preferred; otherwise (and for `numLod == 0` structures such as Stormwind or Ironforge), pure-NumPy grid vertex clustering quantizes local vertices onto a configurable voxel grid (default `1.0` yards), drops degenerate triangles (`i0 == i1`, `i1 == i2`, or `i0 == i2`), expands surviving triangles with clustered positions and their original per-corner `MOTV` UVs (never warping UV tiling), and recomputes flat per-face unit normals.
  - **City liquids (`MLIQ`):** when a group carries an `MLIQ` subchunk (falling back to LOD0 `MLIQ` when an LOD1/LOD2 group mesh omits it, as in Stormwind's canals and Undercity's slime), the already-clean `MLIQ` quad mesh bypasses clustering, transforms via `modf_to_world_coords`, computes flat face normals (`+z` up), and emits untextured (`texture_fdid = 0`) triangles colored by `MOGP.liquid_type`: lava/magma (`(232, 92, 24)` for IDs `3`, `7`, `11`, `19`, `1174`, `1177`, `1267`, `1295` such as Ironforge), slime/fel (`(76, 148, 52)` for IDs `4`, `8`, `12`, `15`, `20`, `21`, `1268`, `1269`, `1341`, `1345`, `1347–1349` such as Undercity), and water/canals (`(44, 124, 158)` for IDs `5`, `1240`, `1290`, `1344`, etc. such as Stormwind canals).
  - **Coordinate transform (`wow:world`):** local WMO vertices are transformed by `MODF` scale, Euler rotation, and world position into `wow:world` normalized `[x_norm, y_norm]` (`[0.0, 1.0]` across the `128 × 128` ADT world grid) and `z_yards` (subtracting `placement.min_terrain_z ?? 0.0` so elevated island maps align with baked Terrain-RGB DEM tiles). Transformed triangles are bucketed into their containing world ADT cell `(wx, wy)`.
- **M2 world-object filtering, LOD selection, and height compensation (`wowmap_import/buildings.py`):**
  - **Cross-ADT `MDDF` deduplication & filtering:** `_obj0.adt` `MDDF` entries are deduplicated across all non-excluded ADTs of a map by `unique_id`. M2s with zero mesh vertices/triangles, flat `<= 2`-triangle zero-thickness billboards, or scaled mesh bounding-box extent `< min_m2_extent_yards` (default `4.5` yards, measured on the selected skin's referenced vertices rather than `MD20.bounding_box` so animated flight-orbit critters are skipped) are excluded.
  - **LOD selection, clustering & WebP textures:** selects the lowest-poly valid LOD skin in `SFID` (falling back to LOD0 if `vertex_base` validation fails), applies UV-preserving grid clustering (`1.0` yd) when triangle count exceeds `CLUSTERING_MIN_TRIANGLES` (`200`), resolves diffuse BLP average RGB + exports `512px` RGB WebP textures to `/tiles/3d/tex/{fdid}.webp`, and writes M2 triangles into the exact same per-ADT `WMB2` tiles and `/tiles/3d/index.json` alongside WMOs.
  - **1:1 vertical building/monument height compensation:** for every M2 placement and every non-mega-city WMO placement (`max(bounds_max[0] - bounds_min[0], bounds_max[2] - bounds_min[2]) < MEGA_WMO_EXTENT_YARDS = 250.0`), computes `anchor_z = max(entry.position[1] - z_offset, 0.0)` and encodes `z_adj > anchor_z` as `anchor_z + (z_adj - anchor_z) / TERRAIN_EXAGGERATION_COMPENSATION` (`0.55`), leaving `z_adj <= anchor_z` unboosted so foundations and roots stay anchored in the DEM while structures above ground render at true 1:1 vertical proportions. Mega-city WMOs (`>= 250.0` yards) remain unboosted (`z_adj`) so multi-elevation city districts and canals stay flush on terrain slopes.
- **Compact binary building tile format (`/tiles/3d/{wx}_{wy}.wmb`, `/tiles/3d/tex/{fdid}.webp` & `index.json`):**
  - For each world cell `(wx, wy)` with non-empty building geometry, the importer groups triangles by `texture_fdid` ascending and writes `TILES_DIR/3d/{wx}_{wy}.wmb` (`WMB2`):
    - **16-byte header (little-endian `<4sIII`):** magic `"WMB2"` (`4s`), `version` (`uint32 = 2`), `vertex_count` (`uint32`), `batch_count` (`uint32`).
    - **Batch table (`batch_count × 12` bytes, little-endian `<III` per batch):** `texture_fdid` (`uint32`, `0` = untextured, use per-vertex `color` fallback), `first_vertex` (`uint32`), `vertex_count` (`uint32`, multiple of 3).
    - **Flat non-indexed triangle vertex payload (`28` bytes/vertex):** `float32 x_norm`, `float32 y_norm`, `float32 z_yards`, `float32 u`, `float32 v` (`MOTV` top-left origin), `int8 nx`, `int8 ny`, `int8 nz`, `int8 pad_n` (normalized normal packed to `[-127, 127]`), `uint8 r`, `uint8 g`, `uint8 b`, `uint8 pad_c` — suitable for direct `gl.bufferData` upload with zero JavaScript vertex parsing.
  - Writes `TILES_DIR/3d/index.json` containing `{ "version": 2, "tiles": [{ "wx": int, "wy": int, "file": "{wx}_{wy}.wmb", "triangles": int, "bytes": int }, ...] }`, merging or updating tiles cleanly when baking a single map without erasing other already-baked maps.
- CLI: `wowmap-import terrain --map-id <id>` imports one map; `--all` imports every supported map. `wowmap-import dem (--map-id <id> | --all) [--no-db]` bakes Terrain-RGB DEM tiles. `wowmap-import buildings (--map-id <id> | --all) [--no-db]` bakes combined WMO + M2 `WMB2` building meshes, WebP textures, and `/tiles/3d/index.json` across all 3 supported maps (`0`, `1`, `2991`).
- After a run with no failed tiles, the importer upserts the map's row in `maps` (id, internal name, build, zoom
  range, tile size, ADT bounds, `world_x`, `world_y`, import time). If any tile failed, the row is not written.
  When `wowmap-import buildings` runs with `write_db=True` (`--no-db` omitted) and no fatal errors occur, it touches
  `maps.imported_at` for each baked map so the web client cache-buster (`?v=<importedAtMs>`) invalidates cached
  `/tiles/3d/index.json`, `.wmb`, and texture files.
- Logs are JSON with `trace_id` and `span_id`, the start, end and duration of each step, and the tile counts. Absolute
  paths are redacted only on path boundaries. Terrain imports also log ADTs with/without liquid, liquid cells,
  transparent cells, cells per liquid type id, and liquid read errors (each one is a warning, the tile stays opaque).
  Building imports emit OpenTelemetry spans and structured JSON logs (`buildings.summary`) recording `unique_wmos`, `wmo_groups`,
  `mddf_entries`, `unique_m2s`, `m2_skipped_small`, `m2_errors`, `triangles_in`, `triangles_out`, `wmb_tiles_written`,
  `total_bytes`, `textures_written`, and per-WMO/M2 warnings (missing BLPs or unreadable M2/skin/WMO group files never
  abort the run).

- **Logs and progress:** every run writes one JSON object per line (timestamp, level, event, trace/span ids and
  the event fields) to stdout.
  - `--log-file PATH` (default `IMPORT_LOG_FILE`) appends the identical lines to a file (UTF-8, flushed per record,
    parent directory created), so long runs can be followed outside the console.
  - Structured progress events: `foliage.census_progress { scanned, total, found }`,
    `foliage.validate_progress { done, total, kept }`,
    `foliage.bake_progress { done, total, page, pages, fdid, triangles, seconds }` and
    `foliage.page_written { page, pages, layers, albedo_bytes, surface_bytes }`.
  - `foliage.species_unbakeable` (`warning`) and `foliage.species_skipped` explain dropped species.
  - `step.start` / `step.end` / `step.error` and the `*.summary` records are the source of truth for phase timings
    and final counters.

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
- **Given** the client is mounted and map bounds/offsets are known, **when** `wowmap-import buildings` runs (for `--map-id` or `--all`),
  **then** `_obj0.adt` `MODF` and `MDDF` placements are deduplicated by `unique_id`, WMO groups, `MLIQ` city liquids, and
  large M2 world objects (`>= 4.5` yards) are parsed, simplified with UVs preserved, and height-compensated (1:1 above
  `anchor_z` for M2s and non-mega-city WMOs `< 250.0` yards), compact `WMB2` tiles (`/tiles/3d/{wx}_{wy}.wmb`), WebP
  textures (`/tiles/3d/tex/{fdid}.webp`), and `/tiles/3d/index.json` are written, and `maps.imported_at` is updated
  when `write_db=True`.

- **Given** a long import, **when** it runs with `--log-file .me/logs/<name>.log`, **then** the file receives
  the same JSON lines as stdout and a viewer can show the current phase, percentage and counters without the
  console.

## Notes
- Format quirks found on the real client are in `.me/research/wowread-format-probes/findings.md` and
  `.me/research/blte-magic-failures/findings.md`.
- Unit tests use synthetic bytes only (`importer/tests/`).
