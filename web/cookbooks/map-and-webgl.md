# Map, CRS, and WebGL2 layers

Rules for `src/map/` and `Caddyfile`. Pure math and binary parsers stay free of `maplibre-gl` and WebGL imports so they run in Node tests.

## MapLibre worker and map setup

- Import the worker with Vite's `?worker&url` query (`maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url`) and call `setWorkerUrl()` at module load in `src/map/world-map.ts`.
- Keep the style self-contained (`worldStyle()`): zero external glyphs, sprites, or tile hosts.
- Preserve `fadeDuration: 0`, `RASTER_FADE_MS = 0`, `maxTileCacheSize: 512`, `maxTileCacheZoomLevels: 8`, and `cancelPendingTileRequestsWhileZooming: false` to prevent tile pop-in on fast zoom out.
- Register `zoomstart` / `zoomend` listeners to call `water.setZooming(true|false)` and tear down every listener and custom layer inside `remove()`.

## Flat planar CRS and geometry

- `src/map/world-geometry.ts` defines the `128 x 128` ADT world square (`ADT_SIZE_YARDS = 1600 / 3`, `WORLD_EXTENT_YARDS = 128 * ADT_SIZE_YARDS`).
- `ensureWowProjection()` registers custom planar CRS `wow:world` via `lngLatToWorldYards` and `worldYardsToLngLat` with `origin: [0, WORLD_EXTENT_YARDS]` and `extentAtZoom0: WORLD_EXTENT_YARDS`. Re-register if `sizeAdt` changes.
- Clamp pan limits using `PAN_LIMIT_INSET_DEG = 10` (`panLimitBounds`, `panLimitBoundsForViewport`) so MapLibre never pins the camera to the antimeridian.
- Intersect outlier islands (e.g. GM Island on Kalimdor) via `MAINLAND_ADT_BOUNDS` in `continentCellRect()`.
- `src/map/grid-math.ts` maps cursor `[lng, lat]` to world cells and continent-local `(adtX, adtY)` (`resolveCursorCell`) and chooses adaptive grid spacing (`1`, `4`, or `8` cells via `gridStepForZoom`).

## DEM terrain and map styles

- Keep 2.5D terrain always active (`setTerrain({ source: "dem-terrain", exaggeration: 0.55 })`); the 2D/3D toggle only eases camera pitch (`0` vs `52` deg) and respects `prefers-reduced-motion`.
- Use two separate `raster-dem` sources (`dem-terrain` and `dem-hillshade`, `encoding: "mapbox"`, `maxzoom: Math.min(world.maxZoom, 7)`) so MapLibre terrain and hillshade do not contend on the same source.
- Visual styles live in `src/state/map-style.ts` (`"clean"` default, `"realistic"`, stored under `wowmap.style` with `try/catch` fallback):
  - `"clean"`: flat building vertex colors (`buildings.setFlatShading(true)`), foliage hidden (`effectiveTreesVisible`), calm liquids (`water.setCalm(true)`), softer hillshade (`0.09`, shadow alpha `0.20`).
  - `"realistic"`: baked WebP building textures, foliage enabled, full liquid detail, hillshade `0.14` (shadow alpha `0.32`).

## Custom WebGL2 water layer

- `src/map/water-layer.ts` renders a full-viewport clip-space quad under the `world` raster layer (`instance.addLayer(water.layer, "world")`), reconstructing Mercator world coordinates with the inverse projection matrix (`u_inverse`).
- Timing rules live in `src/map/water-timing.ts` (30-60 FPS clamp, default `60` FPS; `reducedMotion` freezes `u_time = 0` with no animation loop).
- Coastal bathymetry and surf use an `R8` distance field built from the z0 tile alpha channel in `src/map/coast-distance.ts`.
- Discrete liquid categories and downhill river flow vectors come from `liquids.png` (`u_liquid_type`, `NEAREST` filtering): R channel encodes ocean `0`, lake `42`, river `85`, swamp `128`, lava `170`, fel/slime `212`, tar `255`; `(G, B)` encodes flow centered at `128, 128`.
- Do not bump `terrainTileRevision` while `zooming` is true; bump once on `zoomend`.

## Custom WebGL2 buildings layer and WMB2 format

- `src/map/buildings-format.ts` parses binary `WMB2` tiles (`WMB_MAGIC = "WMB2"`, `WMB_VERSION = 2`):
  - 16-byte little-endian header: `magic`, `version`, `vertex_count`, `batch_count`.
  - 12-byte batch entries: `texture_fdid`, `first_vertex`, `vertex_count`. High bit `WMB_BATCH_FLAG_FOLIAGE` (`0x80000000`) marks M2 foliage; mask with `WMB_TEXTURE_FDID_MASK` (`0x7fffffff`) to get the FileDataID.
  - 28-byte interleaved vertex stride: `float32 x,y,z` + `float32 u,v` + `int8 nx,ny,nz,pad` + `uint8 r,g,b,pad`.
  - Validate exact byte length `16 + batchCount * 12 + vertexCount * 28` and batch bounds before uploading.
- `src/map/buildings-layer.ts` preloads all tiles from the 3D index (`PRELOAD_CONCURRENCY = 8`, `DEFAULT_MAX_GPU_BUFFERS = Infinity`, no LRU eviction) nearest-first (`popNearestBuildingTile`) and reports progress via `onLoadProgress`.
- Keep `u_exaggeration` equal to `TERRAIN_EXAGGERATION` (`0.55`) so buildings stay flush with terrain.
- Textured batches use mipmapped WebP textures (`buildingTextureUrl`) with alpha cutout `texel.a < 0.35`. Untextured MLIQ city liquid batches are classified by vertex color into procedural lava, slime, or city water.

## Static tile serving and caching

- Append `?v=${world.importedAtMs}` to world, DEM, liquid, and 3D asset URLs (`worldTileUrlTemplate`, `demTileUrlTemplate`, `buildingsIndexUrl`, `buildingsTileUrl`, `buildingTextureUrl`).
- `Caddyfile` serves missing `.webp` and DEM `.png` tiles as `204 No Content` (not `404`), keeps `404` for absent `liquids.png`, and sets `Cache-Control: public, max-age=31536000, immutable`.
