# Tasks: terrain-25d

## Group 1: Importer DEM baking & Caddy serving
- [x] Add `importer/src/wowmap_import/dem.py` (or helpers in `tiles.py` / `pyramid.py`): Mapbox Terrain-RGB encode/decode (`-10000 + (R*65536 + G*256 + B)*0.1`), `parse_root_heights(root_bytes)` -> `512 × 512` `z7` PNG encoding, and height-space `z6..z0` 2 × 2 parent compositing (missing sea quadrants = `0.0` yards) written to `TILES_DIR/dem/{z}/{x}/{y}.png`.
- [x] Wire `wowmap-import dem (--map-id N | --all) [--no-db]` in `cli.py` and `terrain.py` (and structured OpenTelemetry logging of `dem_tiles_written`, `dem_pyramid_written`, errors/skips).
- [x] Add unit tests in `importer/tests/test_dem.py` covering Terrain-RGB encode/decode round-trips, `0.0` sea-level encoding, carry-safe `z6..z0` parent downsampling, and `parse_root_heights` -> `z7` baking using synthetic bytes only.
- [x] Update `web/Caddyfile` so missing `/tiles/dem/*.png` returns HTTP `204 No Content` and existing `/tiles/dem/*.png` returns `200 image/png` with immutable cache headers (keeping `/tiles/world/liquids.png` returning `404` when absent).

## Group 2: Planar CRS, `raster-dem`, hillshade, and `2D / 2.5D` camera
- [x] Add planar projection helpers in `web/src/map/world-geometry.ts` (`WORLD_EXTENT_YARDS = 128 * (1600 / 3)`, `demTileUrlTemplate`, and planar `[lng, lat] <-> [x_yards, y_yards]` forward/inverse converters) with unit tests in `web/src/map/world-geometry.test.ts`.
- [x] Register `"wow:world"` via `addProjection` in `web/src/map/world-map.ts`, set `projection: { type: "wow:world" }` in the style, add separate `"dem-terrain"` and `"dem-hillshade"` `raster-dem` sources (`z0..z7`), and add the `"hillshade"` layer above `"world"`.
- [x] Enable `maxPitch: 60`, `pitchWithRotate: true`, `touchPitch: true`, and `visualizePitch: true`; implement `setViewMode("2d" | "3d")` (`easeTo` respecting `prefers-reduced-motion`, `setTerrain` activation/deactivation, and syncing manual pitch changes via callback).
- [x] Add `2D / 2.5D` toggle state in `web/src/state/map-view.svelte.ts`, button in `web/src/components/TopBar.svelte`, wiring in `web/src/App.svelte` / `WorldMap.svelte`, and `es`/`en` i18n keys (`en.json`, `es.json`) keeping i18n parity tests passing.

## Group 3: Terrain-draped water, grid, and 2.5D annotation compatibility
- [x] Extend `web/src/map/water-layer.ts` with `renderToTerrainTile` and `terrainTileRevision` so animated liquids (ocean, surf, Maelstrom, lakes, rivers, swamps, lava, fel, tar) drape onto the 3D terrain mesh when `setTerrain` is active, while keeping the 2D `render()` fast path intact.
- [x] Update `web/src/map/grid-overlay.ts` to subdivide visible grid lines when `pitch > 0` so lines follow terrain relief cleanly without cutting through peaks.
- [x] Update `WorldMapHandle.getCameraState()` in `web/src/map/world-map.ts` to report `mode: "3d"` when terrain/pitch is active, and verify drawing, hit-testing, and `captureSnapshot()` work in 2.5D.

## Group 4: Verification & Phase 1b prototype bake
- [x] Bake Eastern Kingdoms (`map_id = 0`) DEM tiles locally (`wowmap-import dem --map-id 0`) and run the stack (`mise run up`).
- [ ] Run `mise run test`, `mise run check`, `mise run check-specs`, and complete the `validation.md` scorecard checks in the browser (including open-annotation review via `mise run annotations`).
