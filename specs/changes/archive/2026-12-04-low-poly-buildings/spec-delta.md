# Spec delta: low-poly-buildings

## Capability: client-import (modified)

### Added requirements
- **WMO and `_obj0.adt` parsing (`wowread/wmo.py`):**
  - `wowread/wmo.py` parses binary WMO placement and geometry chunks with `numpy` array outputs (`NDArray`) and zero database or importer dependencies:
    - `_obj0.adt` placements (`MODF` plus `MWMO`/`MWID` string tables): parses `MODF` entries (64 bytes each), supporting both `modf_use_filedataid` (`flags & 0x0008`, reading `name_id` directly as the WMO root FileDataID) and legacy `MWMO`/`MWID` filename lookup fallback when `0x0008` is clear, returning `unique_id`, FileDataID or normalized client path, position, rotation, and scale.
    - WMO root (`MOHD`, `MOMT`, `MOGI`, `GFID`): extracts material entries (`MOMT` diffuse texture FileDataIDs or names), group metadata (`MOGI` flags and bounding boxes), and optional LOD FileDataIDs (`GFID`, `numLod` × `group_count` entries).
    - WMO groups (`MOGP`): extracts vertex positions (`MOVT`), first-layer `(u, v)` texture coordinates (`MOTV`, zero-padded/defaulted when absent or shorter than `MOVT`), triangle index list (`MOVI`), per-triangle material info (`MOPY`, `MPY2`, or `MOBA` batches for LOD1–LOD3 groups), skipping collision-only faces (`0xFF` / `0xFFFF`), and optional `MLIQ` city liquid surfaces tagged with `MOGP.liquid_type` (`offset 52`, `uint32`). Each active `MLIQ` tile (`(flag & 0x0F) != 0x0F`) expands into two local triangles on the `533.33333 / 128` yard grid (`4.1666667` yd/cell), falling back to `MLIQ.base_z` for any zero/non-finite vertex height. All WMO groups (both `EXTERIOR`/`EXTERIOR_LIT` and `0x2000` outdoor city district/facade groups such as Stormwind, Ironforge, Dalaran, Stratholme, Booty Bay, and Blackrock) are included.
- **Low-poly simplification, material coloring, WebP textures & world transform (`wowmap_import/buildings.py`):**
  - **Cross-ADT deduplication:** `_obj0.adt` `MODF` placements are deduplicated across all non-excluded ADTs of a map by `unique_id` so multi-ADT structures (such as Stormwind City) are simplified and baked once instead of once per overlapping ADT.
  - **Material diffuse colors & compact WebP textures:** each material's diffuse BLP texture is decoded once via `wowread.blp.decode_blp` using an in-memory cache keyed by `texture_fdid`:
    1. Reduces the image to its average `(r, g, b)` color (`uint8`) for instant per-vertex fallback while textures stream or when untextured.
    2. Exports `/tiles/3d/tex/{fdid}.webp` atomically (when not already written in the run, or when absent on disk, stored as legacy `RGBA`, or smaller than `min(512, max(source_w, source_h))`), always converting to `RGB` (dropping WoW's specular alpha channel so Pillow lossy WebP never zeroes `alpha == 0` pixels to black), resizing down with `LANCZOS` to at most `512px` on the longest side while preserving aspect ratio, and encoding as WebP (`quality=80`).
    Missing or unreadable textures fall back to `texture_fdid = 0` and neutral stone grey `(152, 148, 140)`.
  - **All-group inclusion & UV-preserving pure-NumPy low-poly simplification:** includes every WMO group in `MOGI` (so `0x2000` city districts/facades such as Stormwind Canals/Trade District/Mage Quarter/Old Town, Ironforge, Dalaran, Stratholme, Booty Bay, and Blackrock are never dropped, while the GPU depth buffer occludes closed interiors underneath roofs and terrain). For each group, when `GFID` provides a non-zero LOD1 or LOD2 FileDataID, that LOD group asset is preferred; otherwise (and for `numLod == 0` structures such as Stormwind or Ironforge), pure-NumPy grid vertex clustering quantizes local vertices onto a configurable voxel grid (default `1.0` yards), drops degenerate triangles (`i0 == i1`, `i1 == i2`, or `i0 == i2`), expands surviving triangles with clustered positions and their original per-corner `MOTV` UVs (never warping UV tiling), and recomputes flat per-face unit normals.
  - **City liquids (`MLIQ`):** when a group carries an `MLIQ` subchunk (falling back to LOD0 `MLIQ` when an LOD1/LOD2 group mesh omits it, as in Stormwind's canals and Undercity's slime), the already-clean `MLIQ` quad mesh bypasses clustering, transforms via `modf_to_world_coords`, computes flat face normals (`+z` up), and emits untextured (`texture_fdid = 0`) triangles colored by `MOGP.liquid_type`: lava/magma (`(232, 92, 24)` for IDs `3`, `7`, `11`, `19`, `1174`, `1177`, `1267`, `1295` such as Ironforge), slime/fel (`(76, 148, 52)` for IDs `4`, `8`, `12`, `15`, `20`, `21`, `1268`, `1269`, `1341`, `1345`, `1347–1349` such as Undercity), and water/canals (`(44, 124, 158)` for IDs `5`, `1240`, `1290`, `1344`, etc. such as Stormwind canals).
  - **Coordinate transform (`wow:world`):** local WMO vertices are transformed by `MODF` scale, Euler rotation, and world position into `wow:world` normalized `[x_norm, y_norm]` (`[0.0, 1.0]` across the `128 × 128` ADT world grid) and `z_yards` (subtracting `placement.min_terrain_z ?? 0.0` so elevated island maps align with baked Terrain-RGB DEM tiles). Transformed triangles are bucketed into their containing world ADT cell `(wx, wy)`.
- **Compact binary tile format (`/tiles/3d/{wx}_{wy}.wmb`, `/tiles/3d/tex/{fdid}.webp` & `index.json`):**
  - For each world cell `(wx, wy)` with non-empty building geometry, the importer groups triangles by `texture_fdid` ascending and writes `TILES_DIR/3d/{wx}_{wy}.wmb` (`WMB2`):
    - **16-byte header (little-endian `<4sIII`):** magic `"WMB2"` (`4s`), `version` (`uint32 = 2`), `vertex_count` (`uint32`), `batch_count` (`uint32`).
    - **Batch table (`batch_count × 12` bytes, little-endian `<III` per batch):** `texture_fdid` (`uint32`, `0` = untextured, use per-vertex `color` fallback), `first_vertex` (`uint32`), `vertex_count` (`uint32`, multiple of 3).
    - **Flat non-indexed triangle vertex payload (`28` bytes/vertex):** `float32 x_norm`, `float32 y_norm`, `float32 z_yards`, `float32 u`, `float32 v` (`MOTV` top-left origin), `int8 nx`, `int8 ny`, `int8 nz`, `int8 pad_n` (normalized normal packed to `[-127, 127]`), `uint8 r`, `uint8 g`, `uint8 b`, `uint8 pad_c` — suitable for direct `gl.bufferData` upload with zero JavaScript vertex parsing.
  - Writes `TILES_DIR/3d/index.json` containing `{ "version": 2, "tiles": [{ "wx": int, "wy": int, "file": "{wx}_{wy}.wmb", "triangles": int, "bytes": int }, ...] }`, merging or updating tiles cleanly when baking a single map without erasing other already-baked maps.
- **CLI, database & telemetry:**
  - Add `wowmap-import buildings (--map-id N | --all) [--no-db]` to `importer/src/wowmap_import/cli.py`.
  - When `write_db=True` (`--no-db` omitted) and no fatal errors occurred, touch `maps.imported_at` for each baked map so the web client cache-buster (`?v=<importedAtMs>`) invalidates cached `/tiles/3d/index.json` and `.wmb` files.
  - Emit OpenTelemetry spans and structured JSON logs recording `unique_wmos`, `wmo_groups`, `triangles_in`, `triangles_out`, `wmb_tiles_written`, `total_bytes`, `textures_written`, and per-WMO warnings (missing BLPs or unreadable groups never abort the run).
  - First-slice target is **Eastern Kingdoms (`map_id = 0`)**; Kalimdor (`1`) and Zephras Isle (`2991`) use the same pipeline when invoked.

## Capability: map-viewer (modified)

### Modified requirements
- **Static tile serving (`web/Caddyfile`):**
  - Under `/tiles/*`, serve `/tiles/3d/*.wmb` with `Content-Type: application/octet-stream` and `Cache-Control: public, max-age=31536000, immutable`, and serve `/tiles/3d/index.json` with `Content-Type: application/json` (returning `404` when `/tiles/3d/index.json` is absent so the viewer treats unbaked buildings as a clean no-op).
- **TopBar controls & i18n (`web/src/components/TopBar.svelte`, `web/src/i18n/`):**
  - Add a localized (`es`/`en`) `Buildings` (`Edificios` / `Buildings`) visibility toggle in `TopBar.svelte` (enabled by default and always visible in the top bar) with matching i18n keys verified by the existing catalog-parity test.

### Added requirements
- **Native WebGL2 3D buildings layer (`web/src/map/buildings-layer.ts` + `world-map.ts`):**
  - Registers a MapLibre `CustomLayerInterface` (`id: "buildings"`, `type: "custom"`, `renderingMode: "3d"`, zero `three.js` dependency) positioned cleanly in the 3D scene pass.
  - Always activates 2.5D terrain (`setTerrain({ source: "dem-terrain", exaggeration: 0.55 })`) and 3D buildings (`buildings.setActive(true)`) immediately on map style load regardless of initial camera pitch (2D software-rendering fallback is deferred to future hardware-acceleration detection); `setViewMode("2d" | "3d")` animates camera pitch/bearing smoothly (`0°` top-down vs `52°` tilted) without disabling terrain or buildings, and `getCameraState()` reports `mode: "3d"` whenever terrain is active.
  - Lazily fetches `/tiles/3d/index.json?v=<importedAtMs>` once; if the response is `404` or empty, remains a silent no-op with zero console errors.
  - Streams visible `.wmb` meshes for world ADTs intersecting the current viewport at all zoom levels (`BUILDINGS_MIN_ZOOM = 0`) whenever `buildingsVisible === true` and 2.5D terrain is active, maintaining a bounded LRU GPU `WebGLBuffer` cache (default capacity `1024`, deleting GPU buffers on LRU eviction and inside `onRemove`).
  - **Depth-shared projection:** vertex shader transforms `(x_norm, y_norm, (z_yards * u_exaggeration) / WORLD_EXTENT_YARDS, 1.0)` via MapLibre 6.18's `defaultProjectionData.mainMatrix`, sharing the exact terrain depth buffer with `DEPTH_TEST`, `depthMask(true)`, and `CULL_FACE` enabled so mountains and hillsides properly occlude behind-ridge structures.
  - **Architectural maquette lighting:** fragment shader combines directional sunlight aligned with the `315°` hillshade azimuth and a warm hemisphere ambient term over per-vertex material RGB.

## Capability: review-annotations (modified)

### Modified requirements
- **Annotation layers context & 3D snapshots (`web/src/map/annotation-context.ts`, `world-map.ts`):**
  - Extend `AnnotationLayers` with `buildings: boolean` capturing whether the 3D buildings layer was visible when the annotation was saved.
  - Composited PNG snapshots (`captureSnapshot()`) capture rendered 3D buildings alongside terrain, water, grid, and annotation overlays when active.
