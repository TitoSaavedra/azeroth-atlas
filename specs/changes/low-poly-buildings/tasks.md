# Tasks: low-poly-buildings

## Group 1: Client WMO parser (`wowread/wmo.py`) & CASC verification
- [ ] Probe Eastern Kingdoms (`map_id = 0`) Stormwind / Elwynn `_obj0.adt` and root/group WMO chunks against the read-only local WoW Forever CASC client (`/wow`) via a short script under `.me/research/` (no game-derived data committed) to confirm `MODF` flags (`0x0008` vs `MWMO`), `MOMT` texture FDID layout, `GFID` LOD layout, and exterior group flags (`0x0008`).
- [ ] Implement `importer/src/wowread/wmo.py` (stdlib only): `_obj0.adt` `MODF`/`MWMO`/`MWID` placement parser, WMO root (`MOHD`, `MOMT`, `MOGI`, `GFID`) parser, and WMO exterior group (`MOGP`, `MOVT`, `MOVI`, `MOPY` skipping `material_id == 0xFF`) parser with full Google-style docstrings and strict typing.
- [ ] Add unit tests in `importer/tests/test_wmo.py` using synthetic binary chunks only, covering `MODF` (`0x0008` and `MWMO`/`MWID` fallback), `MOMT`/`MOGI`/`GFID`, and exterior `MOGP`/`MOVT`/`MOVI`/`MOPY` filtering.

## Group 2: Simplification, `.wmb` baking, CLI & Caddy serving
- [ ] Implement `importer/src/wowmap_import/buildings.py`: cross-ADT `unique_id` deduplication, cached `wowread.blp.decode_blp` average-RGB material extraction (stone-grey fallback), `GFID` LOD2/LOD3 preference + pure-NumPy grid vertex clustering (default `2.5`-yard cell size, degenerate triangle removal, flat face normals), `MODF` -> `wow:world` coordinate transform (`x_norm`, `y_norm`, `z_yards - min_terrain_z`), and `.wmb` (`WMB1`, 20 B/vertex) + `index.json` serialization.
- [ ] Wire `wowmap-import buildings (--map-id N | --all) [--no-db]` into `importer/src/wowmap_import/cli.py`, updating `maps.imported_at` when `write_db=True` and emitting OpenTelemetry spans/logs (`unique_wmos`, `triangles_in`, `triangles_out`, `wmb_tiles_written`).
- [ ] Add unit tests in `importer/tests/test_buildings.py` covering `unique_id` deduplication, NumPy vertex clustering & normal recomputation, coordinate transforms, `WMB1` binary header/stride layout, and `index.json` merging.
- [ ] Update `web/Caddyfile` to serve `/tiles/3d/*.wmb` as `application/octet-stream` (`Cache-Control: public, max-age=31536000, immutable`) and `/tiles/3d/index.json` as `application/json` (404 when absent).

## Group 3: WebGL2 3D layer, TopBar toggle, i18n & annotation context
- [ ] Implement `web/src/map/buildings-layer.ts` (`type: "custom"`, `renderingMode: "3d"`, zero `three.js`): lazy `index.json` loading (graceful `404` no-op), viewport ADT streaming at `zoom >= 5` in 2.5D mode, LRU GPU `WebGLBuffer` cache with explicit `deleteBuffer` cleanup, `defaultProjectionData.mainMatrix` projection sharing the terrain depth buffer (`DEPTH_TEST` + `depthMask(true)` + `CULL_FACE`), and `315°` directional + warm ambient shading.
- [ ] Wire `buildings-layer.ts` into `web/src/map/world-map.ts`, add `buildingsVisible` state (default `true`) to `web/src/state/map-view.svelte.ts`, add the `Buildings` toggle button to `web/src/components/TopBar.svelte` / `web/src/App.svelte`, and add `es`/`en` i18n keys (`web/src/i18n/en.json`, `es.json`).
- [ ] Add `buildings: boolean` to `AnnotationLayers` in `web/src/map/annotation-context.ts` and ensure `captureSnapshot()` captures visible 3D buildings.
- [ ] Add/update Vitest unit tests (`web/src/map/buildings-layer.test.ts` or geometry/LRU helpers, `annotation-context.test.ts`, and `i18n` parity tests) plus `mise run check` and `mise run test`.

## Group 4: Eastern Kingdoms (`map_id = 0`) bake & live visual validation
- [ ] Run `wowmap-import buildings --map-id 0` locally against the read-only client to bake Eastern Kingdoms `.wmb` tiles and `TILES_DIR/3d/index.json`, and restart/rebuild `web` via `mise run up`.
- [ ] Execute the full `validation.md` acceptance scorecard in the browser (`http://127.0.0.1:3100`): inspect Stormwind, Ironforge exterior, Goldshire, and Booty Bay at pitch `0°`..`60°`, verify terrain depth occlusion, FPS, zero console/network errors, `Buildings` toggle, and review-annotation snapshot capture.
