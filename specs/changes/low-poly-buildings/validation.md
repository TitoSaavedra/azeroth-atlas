# Validation: low-poly-buildings

## Acceptance checks
- [ ] **WMO & `.wmb` bake (`map_id = 0`):** `wowmap-import buildings --map-id 0` completes cleanly without touching `/wow`, deduplicating multi-ADT WMOs by `unique_id`, writing `TILES_DIR/3d/{wx}_{wy}.wmb` (`WMB1` header, 20 bytes/vertex) and `TILES_DIR/3d/index.json`, and updating `maps.imported_at` in Postgres when `--no-db` is not set.
- [ ] **Graceful absence & Caddy headers:** When `/tiles/3d/index.json` is absent (`404`), the viewer loads normally with zero uncaught errors; when present, Caddy serves `index.json` as `application/json` and `*.wmb` as `application/octet-stream` with `Cache-Control: public, max-age=31536000, immutable`.
- [ ] **Stormwind & multi-ADT integrity:** Stormwind City renders as a cohesive, un-duplicated low-poly architectural mass sitting flush on Elwynn/Stormwind terrain with distinct district roof/wall material colors (derived from diffuse BLPs) and crisp `315°` directional shading.
- [ ] **Pitch `60°` terrain depth occlusion:** Tilting the camera up to `60°` and rotating `360°` around Ironforge exterior, Blackrock / Burning Steppes gates, Goldshire, and Booty Bay shows mountains and terrain ridges cleanly occluding buildings behind them (`DEPTH_TEST` + `depthMask(true)` against MapLibre's terrain depth buffer), with zero z-fighting or floating islands.
- [ ] **Streaming & GPU performance:** Panning across Eastern Kingdoms at `zoom >= 5` in 2.5D streams `.wmb` tiles smoothly into the bounded LRU GPU buffer cache, holds interactive frame rates (`>= 30–45 fps` on desktop), pauses/skips rendering cleanly at `zoom < 5` or in `2D` mode, and leaks zero WebGL buffers on eviction or map unmount.
- [ ] **UI toggle, i18n & annotations:** The localized `Buildings` (`Edificios` / `Buildings`) TopBar button toggles 3D building visibility cleanly, `AnnotationLayers.buildings` is recorded in saved review annotations, and `captureSnapshot()` captures 3D buildings in the composited PNG.
- [ ] **Static checks & test suites:** `mise run test`, `mise run check`, and `mise run check-specs` pass with `0` errors and `0` warnings.

## How to verify
1. **Static & unit checks:**
   - `mise run test`
   - `mise run check`
   - `mise run check-specs`
2. **Bake Eastern Kingdoms (`map_id = 0`) buildings & start stack:**
   - Run `docker compose --profile import run --rm --build importer buildings --map-id 0`
   - Run `mise run up`
3. **Browser visual & depth validation (`http://127.0.0.1:3100`):**
   - Switch to **Eastern Kingdoms** and enable **2.5D** mode; confirm `/tiles/3d/index.json` returns `200` and visible `.wmb` chunks load as `application/octet-stream` only once `zoom >= 5`.
   - Fly to **Stormwind**, **Ironforge exterior**, **Goldshire**, and **Booty Bay**; tilt up to `pitch: 60°` and orbit `360°` to verify mountain/hillside occlusion behind terrain ridges and flush ground contact.
   - Toggle **Buildings** off and on in `TopBar` (testing both `en` and `es`), and verify FPS stays smooth while panning across Elwynn -> Westfall -> Stranglethorn.
   - Enable the coordinate grid (`gridVisible = true`), save a test review annotation over Stormwind in 2.5D, verify `context.layers.buildings === true` and `GET /api/annotations/:id/snapshot.png` shows the 3D buildings, then resolve/delete the test annotation.

## Non-regression
- [ ] In `2D` mode (`pitch: 0`), the map, raster tiles, animated liquids, Maelstrom, coordinate grid, and review annotations render identically to before with zero `.wmb` streaming overhead.
- [ ] `dem` (`wowmap-import dem`) and `terrain` (`wowmap-import terrain`) pipelines continue functioning unchanged, and existing `GET /api/health` and `GET /api/maps` contracts remain backward-compatible.
- [ ] `web/src/map/world-map.ts` remains the sole MapLibre integration boundary (`buildings-layer.ts` uses only `CustomLayerInterface` types / WebGL2 APIs and zero `three.js`).
