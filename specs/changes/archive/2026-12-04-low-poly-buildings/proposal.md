# Change: low-poly-buildings

## Why
Phase 1b (`terrain-25d`) validated the single-map `"wow:world"` planar 2.5D terrain renderer on Eastern Kingdoms (`map_id = 0`). Currently, major cities and landmarks (Stormwind, Ironforge exterior, Goldshire, Booty Bay, bridges, towers, and walls) are visible only as flat pixels painted onto the ground minimap/Full-HD textures, leaving elevated 2.5D terrain without architectural silhouettes.

Adding low-poly, material-colored 3D WMO exterior buildings directly inside the existing MapLibre GL 6.18 scene (`renderingMode: "3d"`, sharing the `"wow:world"` projection and terrain depth buffer) advances Phase 3 ("Low-poly buildings and cities, exteriors only, colored by material") without introducing `three.js` or splitting the single-map experience:
- **Zero-dependency client parsing & baking:** `wowread/wmo.py` parses `_obj0.adt` `MODF` placements and WMO root/group geometry directly from the read-only local WoW Forever CASC client, while `wowmap_import/buildings.py` simplifies large buildings via pure-NumPy grid vertex clustering, derives flat face normals and diffuse-BLP average material colors, and packs per-ADT `.wmb` binary buffers ready for direct `gl.bufferData` upload.
- **First-slice validation on Eastern Kingdoms (`map_id = 0`):** validates placement accuracy, deduplication of multi-ADT cities (Stormwind), depth-buffer occlusion against DEM mountains, and WebGL2 frame rate before running the same pipeline on Kalimdor (`1`) and Zephras Isle (`2991`).

## What changes
- **Client WMO parsing (`importer/src/wowread/wmo.py`):**
  - Parse `_obj0.adt` `MODF` placements (supporting both `modf_use_filedataid` flag `0x0008` and `MWMO`/`MWID` filename fallback), preserving `unique_id`, FileDataID / path, position, rotation, and scale.
  - Parse WMO root chunks (`MOHD`, `MOMT` diffuse texture FileDataIDs/names, `MOGI` group flags, and `GFID` group + LOD FileDataIDs) and exterior group chunks (`flags & 0x0008`: `MOGP`, `MOVT` vertices, `MOVI` triangle indices, and `MOPY` per-triangle material flags/IDs, skipping collision-only triangles where `material_id == 0xFF`).
  - Keep `wowread/wmo.py` strictly standard-library only, matching `wowread`'s isolation boundary.
- **Low-poly simplification, material coloring & `.wmb` baking (`importer/src/wowmap_import/buildings.py` + `cli.py`):**
  - Deduplicate `MODF` placements across all ADTs of a map by `unique_id` so multi-ADT structures (such as Stormwind) are processed once and assigned deterministically to world ADT cells.
  - Resolve diffuse material color by decoding each material's diffuse BLP via `wowread.blp.decode_blp` (with an in-memory cache keyed by `texture_fdid`) and taking its average RGB, falling back to neutral stone grey (`#96948E` / `(150, 148, 142)`) when missing or unreadable.
  - Simplify exterior meshes by preferring `GFID` LOD2/LOD3 group files when present (`fdid != 0`), and applying pure-NumPy grid vertex clustering (configurable cell size, default `2.5` yards, dropping degenerate triangles and recomputing flat face normals) for large `numLod == 0` structures (Stormwind, Ironforge, etc.) with zero external binary dependencies.
  - Transform WMO local vertices by `MODF` scale, rotation, and world position into `wow:world` normalized `[x_norm, y_norm]` coordinates and `z_yards` (subtracting `placement.min_terrain_z ?? 0.0` so elevated island maps align with DEM terrain).
  - Emit per-ADT binary files `TILES_DIR/3d/{wx}_{wy}.wmb` (`"WMB1"` 16-byte header + flat 20-byte vertices) and `TILES_DIR/3d/index.json` listing `{ wx, wy, file, triangles, bytes }`.
  - Add CLI subcommand `wowmap-import buildings (--map-id N | --all) [--no-db]`, touching `maps.imported_at` when `write_db=True`, instrumented with OpenTelemetry spans and structured JSON logs.
- **Static serving (`web/Caddyfile`):**
  - Serve `/tiles/3d/*.wmb` with `Content-Type: application/octet-stream` and `Cache-Control: public, max-age=31536000, immutable`, and serve `/tiles/3d/index.json` with `Content-Type: application/json` (never returning `204` for absent `/tiles/3d/index.json` so the client detects unbaked buildings cleanly on `404`).
- **Native WebGL2 3D custom layer & UI (`web/src/map/buildings-layer.ts`, `world-map.ts`, `TopBar.svelte`):**
  - Implement a MapLibre `CustomLayerInterface` (`type: "custom"`, `renderingMode: "3d"`, zero `three.js` dependency) in `web/src/map/buildings-layer.ts`.
  - Lazily fetch `/tiles/3d/index.json?v=<importedAtMs>`, treating `404` as a graceful no-op when no buildings are baked.
  - When 2.5D mode (`terrain` active), `zoom >= 5`, and buildings visibility is enabled, stream visible `.wmb` meshes for ADTs inside the viewport with an LRU GPU buffer cache (explicitly freeing WebGL buffers on eviction and layer `onRemove`).
  - Project `(x_norm, y_norm, (z_yards * u_exaggeration) / WORLD_EXTENT_YARDS, 1.0)` using MapLibre 6.18's `defaultProjectionData.mainMatrix` with `DEPTH_TEST`, `depthMask(true)`, and `CULL_FACE` so buildings share the exact terrain depth buffer.
  - Shade per-vertex material RGB with directional sunlight (matching the `315°` hillshade azimuth) and warm hemisphere ambient lighting for a crisp architectural maquette look.
  - Add an optional `Buildings` toggle button in `TopBar.svelte` (visible by default in 2.5D, localized in `es`/`en`) and record `buildings` visibility in `review-annotations` `layers` context and composited PNG snapshots.

## Affected capabilities
- `client-import` (modified): parse `_obj0.adt` `MODF` and WMO root/exterior groups in `wowread/wmo.py`; simplify and bake `.wmb` meshes + `index.json` via `wowmap-import buildings`.
- `map-viewer` (modified): serve `/tiles/3d/*` in `web/Caddyfile`, render native WebGL2 3D buildings layer in `web/src/map/buildings-layer.ts` + `world-map.ts`, add localized `Buildings` visibility toggle in `TopBar.svelte`.
- `review-annotations` (modified): include `layers.buildings` boolean in `AnnotationLayers` context and verify 3D buildings appear in composited PNG snapshots when visible.

## Out of scope
- Baking Kalimdor (`map_id = 1`) and Zephras Isle (`map_id = 2991`) in the initial slice (the CLI and pipeline support them via `--map-id` / `--all`, deferred until Eastern Kingdoms passes visual and depth validation).
- Interior WMO groups (`flags & 0x2000` / non-exterior rooms), M2 doodads/trees, animated building parts, per-triangle textured UV rendering, and click-to-inspect building popups.
- Navmesh generation or building collision export (deferred to Phase 4 / V3).
- Adding `three.js` or any external WebGL/geometry processing library on either Python or TypeScript side.
