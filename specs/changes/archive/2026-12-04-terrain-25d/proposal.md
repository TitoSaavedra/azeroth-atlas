# Change: terrain-25d

## Why
Before building V1 features on top of MapLibre GL, Phase 1b validates the "one MapLibre map that tilts" cartographic 2.5D technique (`.me/research/3d-technique/findings.md` and `specs/constitution/roadmap.md`) on the **Eastern Kingdoms (`map_id = 0`)**:
- Test whether a flat planar CRS (`addProjection`) in MapLibre GL 6.18 eliminates Web Mercator's latitude-dependent relief stretch (`1 / cos(lat)`), keeping mountain heights consistent from Quel'Thalas to Stranglethorn Vale while preserving existing tiles, coordinates, and PostGIS annotations.
- Bake lossless Terrain-RGB DEM tiles from ADT `MCVT` vertex heights (`parse_root_heights`) on the shared `128 × 128` world grid.
- Tilt smoothly between `2D` (`pitch: 0`) and `2.5D` (`pitch: ~52°`, up to `maxPitch: 60°`) in a single MapLibre instance with hillshade relief, terrain-draped animated water, terrain-following grid lines, and terrain-pinned review annotations — without a separate 3D engine or view switch.

## What changes
- **Importer (`importer/`):**
  - Reuse `parse_root_heights(root_bytes)` in `importer/src/wowmap_import/hd_bake.py` (`1024 × 1024` `float32` heights in yards per ADT) to encode lossless Mapbox Terrain-RGB PNGs (`height_yards = -10000 + (R * 65536 + G * 256 + B) * 0.1`, 512 px) into `TILES_DIR/dem/{z}/{x}/{y}.png` (`z0..z7`, where `z7` = 1 ADT per tile at `512 × 512` px).
  - Scope the Phase 1b prototype bake to **Eastern Kingdoms (`map_id = 0`)** (while keeping the `dem` pyramid builder and CLI `wowmap-import dem --map-id <id> | --all` ready for Kalimdor and Zephras Isle in Phase 2).
  - Omit open-ocean tiles on disk and treat missing child quadrants during `z6..z0` parent merging as `0.0` yards sea level so coastal edges transition smoothly.
- **Static tile serving (`web/Caddyfile`):**
  - Return HTTP `204 No Content` for missing `/tiles/dem/*.png` tiles (verified in MapLibre 6.18 `RasterDEMTileSource.loadTile`: `204` marks the tile loaded with `dem = undefined`, which `Terrain` treats as `0` elevation with zero 404 console errors), while keeping `/tiles/world/liquids.png` returning `404` when absent.
  - Serve existing `/tiles/dem/*.png` with `Content-Type: image/png` and `Cache-Control: public, max-age=31536000, immutable`.
- **MapLibre 6.18 flat planar CRS, 2.5D terrain & hillshade (`web/src/map/`):**
  - Register a flat planar CRS `"wow:world"` via `addProjection(...)` (`tileMatrixSet: { origin: [0, WORLD_EXTENT_YARDS], extentAtZoom0: WORLD_EXTENT_YARDS }`, `WORLD_EXTENT_YARDS = 128 * (1600 / 3) ≈ 68266.67` yards) mapping stored `[lng, lat]` coordinates (`[-180..180, -85.0511..85.0511]`) to planar world yards.
    - Verified in MapLibre 6.18 (`maplibre-gl.mjs`): both `"identity"` and `addProjection` use `worldCoordinateHelper` (`wraps: false`, `worldZFromAltitude(alt) = alt / extentAtZoom0`, `u_latrange = [0, 0]`), giving zero latitude stretch. Using `"wow:world"` with `extentAtZoom0 = WORLD_EXTENT_YARDS` additionally gives true `1:1` physical yard scale (`exaggeration: 1.0` = 1 yard vertical per 1 yard horizontal), accurate `hillshadePrepare` gradient scaling (`u_log2_world_width = log2(68266.67)`), and full compatibility with existing `world-geometry.ts` bounds, `/tiles/world/`, and PostGIS `EPSG:4326` annotations.
  - Configure two separate `raster-dem` sources (`dem-terrain` and `dem-hillshade`) pointing to `/tiles/dem/{z}/{x}/{y}.png?v=<importedAtMs>` (`encoding: "mapbox"`, `tileSize: 512`, `minzoom: 0`, `maxzoom: 7`) — avoiding MapLibre 6.18's runtime quality warning when a single `raster-dem` source is shared between `hillshade` and `setTerrain`.
  - Add a subtle `hillshade` layer over `"world"` raster tiles and raise `maxPitch` to `60`, enabling `pitchWithRotate`, `touchPitch`, and `NavigationControl({ visualizePitch: true })`.
  - Add a `2D / 2.5D` toggle button in `TopBar.svelte` (plus full `es`/`en` i18n keys) that smoothly animates (`easeTo`, honoring `prefers-reduced-motion`) between flat `2D` (`pitch: 0, bearing: 0`, `setTerrain(null)`) and `2.5D` (`pitch: 52`, `setTerrain({ source: "dem-terrain", exaggeration })`), and keep the toggle state synced when the user pitches manually via mouse/touch.
- **Terrain-draped animated water & grid overlay (`web/src/map/`):**
  - Implement MapLibre 6.18's `renderToTerrainTile` + `terrainTileRevision` on `water-layer.ts` when terrain is active so ocean, coastal surf, The Maelstrom, and elevated inland lakes/rivers/lava/swamps/fel/tar drape cleanly onto the 3D terrain mesh in a single RTT pass (keeping the existing fast full-viewport `render()` pass in 2D).
  - Subdivide visible `grid-overlay.ts` lines along segments when pitched (`pitch > 0`) so coordinate grid lines follow mountains and valleys instead of cutting across terrain chords.
- **Terrain-pinned review annotations (`web/src/map/`):**
  - Leverage MapLibre 6.18's terrain-aware `map.project(lngLat)` and `map.unproject(point)` (verified in `maplibre-gl.mjs`) so `pin`, `rect`, `polygon`, and `arrow` annotations automatically pin to terrain elevation and raycast onto terrain surfaces.
  - Update `WorldMapHandle.getCameraState()` to report `mode: "3d"` when terrain/pitch is active (alongside live `pitch` and `bearing`), and keep drawing, hit-testing, and composited PNG snapshot capture working in 2.5D.

## Affected capabilities
- `client-import` (modified): bake lossless Mapbox Terrain-RGB DEM pyramid (`/tiles/dem/{z}/{x}/{y}.png`, `z0..z7`, 512 px) from root ADT `MCVT` heights (`parse_root_heights`), starting with map `0` (Eastern Kingdoms).
- `map-viewer` (modified): flat planar CRS (`addProjection("wow:world")`), `raster-dem` + `hillshade` + `setTerrain`, `2D / 2.5D` TopBar toggle & free mouse tilt up to `maxPitch: 60`, Caddy `204` handling for `/tiles/dem/*.png`, terrain-draped `water-layer.ts` (`renderToTerrainTile`), terrain-following `grid-overlay.ts`, and `es`/`en` i18n.
- `review-annotations` (modified): live `camera.mode: "3d"` reporting and verified terrain-pinned projection, drawing, hit-testing, and snapshot capture in 2.5D.

## Out of scope
- DEM baking for Kalimdor (`map_id = 1`) and Zephras Isle (`map_id = 2991`) — deferred to Phase 2 once the Eastern Kingdoms Phase 1b prototype passes validation (though the pipeline supports `--map-id` / `--all`).
- 3D buildings, WMO/M2 models, sky/atmosphere domes, or a separate three.js renderer (three.js remains the fallback only if Phase 1b gates fail).
- `GeoJSONSource` worker projection handler (`CRS.definition` / `setProjectionHandler`) — not needed in Phase 1b since annotations use `annotation-overlay.ts`; evaluated in Phase 2 when vector/GeoJSON pin layers are added.
- Rewriting or migrating existing `2D`-era PostGIS `4326` annotation geometries (coordinates remain `4326` / world plane compatible).
