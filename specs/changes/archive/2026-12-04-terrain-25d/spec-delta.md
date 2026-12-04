# Spec delta: terrain-25d

## Capability: client-import (modified)

### Added requirements
- **Terrain-RGB DEM pyramid (`/tiles/dem/{z}/{x}/{y}.png`):**
  - The importer bakes lossless 512 × 512 px RGB PNG elevation tiles (`z0..z7`) on the shared `128 × 128` world grid under `TILES_DIR/dem/{z}/{x}/{y}.png`.
  - **Encoding:** Mapbox Terrain-RGB (`height_yards = -10000.0 + (R * 65536 + G * 256 + B) * 0.1`). Values are clamped to `[-10000.0, 1667721.5]` yards, rounded to `0.1`-yard steps (`int(round((height + 10000.0) * 10.0))`), and packed into 8-bit `R, G, B` channels (`0.0` yards encodes as `(1, 134, 160)`).
  - **Base zoom (`z7`):** for each non-excluded ADT of a map, `parse_root_heights(root_bytes)` extracts the `1024 × 1024` `float32` height grid (in yards) from `MCNK` headers (`0x70`) and `MCVT` offsets, subtracts `placement.min_terrain_z` when set (so elevated island maps such as Isla Zephras meet the sea smoothly at `0.0` yards), clamps negative seabed depths to sea level (`>= 0.0` yards) so ocean ADTs stay flush with missing `204` ocean tiles, and downsamples it with 2 × 2 box averaging in height-space to a single `512 × 512` `z7` tile at `(x + world_x, y + world_y)`.
  - **Parent pyramid (`z6..z0`):** each parent tile merges its 2 × 2 child quadrant tiles (`256 × 256` each) via height-space decoding -> bilinear/average downsample -> Terrain-RGB re-encoding (never RGB channel averaging, which would corrupt 24-bit fixed-point carries across `R/G/B` boundaries). Missing child quadrants (open ocean) default to `0.0` yards sea level during merging.
  - **Omitted empty ocean tiles:** ADTs/world cells without terrain data are not written as files; partial re-imports of one map overwrite its `z7` tiles and rebuild only touched ancestors (`z6..z0`), reading existing sibling map `z7` tiles on disk.
  - **CLI & prototype scope:** add a `dem` subcommand (`wowmap-import dem (--map-id N | --all) [--no-db]`) and optionally invoke DEM baking during `terrain` (or keep `dem` runnable standalone and via `mise`), initially targeting **map `0` (Eastern Kingdoms)** for Phase 1b validation.
  - **Telemetry & unit tests:** log DEM tile counts (`dem_tiles_written`, `dem_pyramid_written`, errors/skips) with `trace_id`/`span_id`; unit-test Terrain-RGB encode/decode round-trips, carry-safe parent merging, and `parse_root_heights` -> `z7` tile output using synthetic bytes only.

## Capability: map-viewer (modified)

### Modified requirements
- **Static tile serving (`web/Caddyfile`):**
  - Under `/tiles/*`, Caddy also returns HTTP **204 No Content** for missing `/tiles/dem/*.png` files (so MapLibre `raster-dem` treats open-sea DEM tiles as loaded at `0` elevation without 404 console errors), while serving existing `/tiles/dem/*.png` with `Content-Type: image/png` and `Cache-Control: public, max-age=31536000, immutable`. Requests for `/tiles/world/liquids.png` continue returning `404` when absent.
- **Flat planar projection (`addProjection("wow:world", ...)`):**
  - The MapLibre map uses a registered flat planar CRS (`"wow:world"`) with `tileMatrixSet: { origin: [0, WORLD_EXTENT_YARDS], extentAtZoom0: WORLD_EXTENT_YARDS }` (`WORLD_EXTENT_YARDS = 128 * (1600 / 3)`), converting between the existing `world-geometry.ts` `[lng, lat]` coordinates and planar world yard coordinates `[0, WORLD_EXTENT_YARDS]`.
  - This eliminates Web Mercator's `1 / cos(lat)` vertical stretch across latitudes, scales terrain displacement with `TERRAIN_EXAGGERATION = 0.55` for balanced cartographic 2.5D relief, and preserves all existing tile URLs, camera framing bounds, and `EPSG:4326` coordinates.
- **Camera pitch & `2D / 2.5D` mode:**
  - Replace `maxPitch: 0`, `pitchWithRotate: false`, `touchPitch: false`, and `visualizePitch: false` with `maxPitch: 60` (`MAX_PITCH_DEG = 60`), `pitchWithRotate: true`, `touchPitch: true`, and `NavigationControl({ showZoom: true, showCompass: true, visualizePitch: true })`.
  - **TopBar `2D / 2.5D` toggle:** a localized (`es`/`en`) button in `TopBar.svelte` switches smoothly via `easeTo` (instant when `prefers-reduced-motion` is set) between `2D` (`pitch: 0, bearing: 0`, terrain disabled) and `2.5D` (`pitch: 52`, terrain enabled). Manual mouse/touch pitching past `1°` enables terrain and updates the active state of the `2D / 2.5D` toggle automatically.

### Added requirements
- **DEM relief & hillshade layers:**
  - The style defines two `raster-dem` sources (`dem-terrain` and `dem-hillshade`) pointing to `/tiles/dem/{z}/{x}/{y}.png?v=<importedAtMs>` (`encoding: "mapbox"`, `tileSize: 512`, `scheme: "xyz"`, `minzoom: 0`, `maxzoom: Math.min(world.maxZoom, 7)` = `7`, `bounds` matching the world) so MapLibre 6.18 renders hillshade and 3D terrain without source-sharing quality warnings and overzooms `z7` DEM at `z8` instead of requesting missing `dem/8/*` tiles.
  - A `hillshade` layer sits above `"world"` raster tiles with subtle shadow-only cartographic shading (`hillshade-exaggeration: 0.14`, `hillshade-shadow-color: "rgba(10, 16, 26, 0.32)"`, transparent `hillshade-highlight-color` and `hillshade-accent-color`) so hand-painted/Full-HD textures with baked `MCNR` shading are never washed out by grey/white overlays in 2D or 2.5D.
  - When `2.5D` / pitch is active, `map.setTerrain({ source: "dem-terrain", exaggeration: TERRAIN_EXAGGERATION })` (`TERRAIN_EXAGGERATION = 0.55`) displaces the terrain mesh smoothly; when returning to `2D` (`pitch === 0`), `map.setTerrain(null)` restores flat 2D rendering.
- **Terrain-draped animated water (`web/src/map/water-layer.ts`):**
  - `water-layer.ts` implements MapLibre 6.18's `CustomLayerInterface.renderToTerrainTile(gl, options)` and `terrainTileRevision` (incremented when the animation frame advances) so when `setTerrain` is active, ocean bathymetry, coastal surf, The Maelstrom, and elevated inland lakes/rivers/swamps/lava/fel/tar are rendered directly into terrain tile RTTs below `"world"` and `"hillshade"` in one draped pass.
  - When terrain is disabled (`2D`), `water-layer.ts` continues using its fast full-viewport `render()` pass with `invertPlaneMatrix`.
- **Terrain-following coordinate grid (`web/src/map/grid-overlay.ts`):**
  - When `pitch > 0` and terrain is active, visible `0..sizeAdt` grid lines are subdivided along segments (e.g. every `1` ADT) before calling `map.project(...)` so grid lines follow terrain relief instead of cutting chords beneath mountains, and cursor readouts continue resolving terrain-raycasted `event.lngLat`.

## Capability: review-annotations (modified)

### Modified requirements
- **Live 2.5D camera mode & terrain-pinned projections (`web/src/map/world-map.ts`):**
  - `WorldMapHandle.getCameraState()` returns `mode: "3d"` whenever terrain is active or `pitch > 0.5°` (and `"2d"` otherwise), along with live `center`, `zoom`, `bearing`, and `pitch`.
  - Drawing (`pin`, `rect`, `polygon`, `arrow`), hit-testing, and `captureSnapshot()` work identically in both `2D` and `2.5D`, relying on MapLibre 6.18's terrain-aware `map.project(lngLat)` and `map.unproject(point)` so annotations remain pinned to the terrain surface as the camera pans, zooms, rotates, or tilts.
