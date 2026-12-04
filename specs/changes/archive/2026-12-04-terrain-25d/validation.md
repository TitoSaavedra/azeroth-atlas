# Validation: terrain-25d

## Acceptance checks
- [ ] **DEM bake (`map_id = 0`):** `wowmap-import dem --map-id 0` writes lossless 512 × 512 Mapbox Terrain-RGB PNGs under `TILES_DIR/dem/{z}/{x}/{y}.png` (`z0..z7`) for Eastern Kingdoms with zero tile failures, carry-safe parent downsampling, and no writes to `/wow`.
- [ ] **No 404s on ocean DEM tiles:** Caddy returns HTTP `204 No Content` for missing `/tiles/dem/*.png` tiles and `200 image/png` for baked tiles; MapLibre renders ocean at elevation `0` with zero console/network errors.
- [ ] **Even relief across latitudes (Gate 1 & 2):** Under `"wow:world"` planar projection, mountain heights in northern Eastern Kingdoms (e.g. Quel'Thalas / Plaguelands) and southern Eastern Kingdoms (e.g. Stranglethorn Vale) show uniform vertical-to-horizontal proportion with zero latitude stretch, and `queryTerrainElevation` returns real WoW heights in yards.
- [ ] **Smooth `2D <-> 2.5D` transition (Gate 5):** Clicking the `2D / 2.5D` button in `TopBar` (and right-dragging / Ctrl-dragging) tilts smoothly between `pitch: 0` and `pitch: ~52°` (up to `maxPitch: 60°`) with no view switch, no horizon clipping/rendering artifacts, and instant snapping when `prefers-reduced-motion: reduce` is enabled.
- [ ] **Hillshade & dual-source cleanliness:** Subtle hillshade relief is visible across Eastern Kingdoms without washing out textures, and MapLibre emits no `"same source for a hillshade layer and for 3D terrain"` console warning.
- [ ] **Terrain-draped animated water (Gate 4):** Ocean, coastal surf, The Maelstrom, and elevated inland lakes/rivers/swamps/lava drape cleanly onto the 2.5D terrain surface without depth-fighting or floating/buried water planes, holding smooth frame rates (`>= 30–45 fps`).
- [ ] **Terrain-following grid & 2.5D annotations:** Coordinate grid lines follow terrain relief when pitched; `pin`, `rect`, `polygon`, and `arrow` annotations pin to terrain coordinates, hit-test accurately, report `camera.mode: "3d"` with live `pitch`/`bearing`, and produce complete composited PNG snapshots via `captureSnapshot()`.
- [ ] **i18n & static checks:** All new UI labels work in `es` and `en` with full key parity; `mise run test`, `mise run check`, and `mise run check-specs` pass with `0` errors and `0` warnings.

## How to verify
1. **Static & unit checks:**
   - `mise run test`
   - `mise run check`
   - `mise run check-specs`
2. **Bake Eastern Kingdoms DEM & start stack:**
   - Run DEM bake for `map_id = 0` (`docker compose --profile import run --rm --build importer dem --map-id 0`).
   - Run `mise run up`.
3. **Browser visual & interactive review (`http://127.0.0.1:3100`):**
   - Inspect DevTools Network/Console: confirm zero `404`s on `/tiles/dem/*.png` (`204` over ocean) and zero MapLibre terrain/hillshade source warnings.
   - Click `Eastern Kingdoms`, toggle `2D / 2.5D`, pan from Quel'Thalas / Plaguelands down to Blackrock Mountain and Stranglethorn Vale, and tilt manually up to `60°` while rotating `360°`.
   - Zoom into elevated water bodies (e.g. Loch Modan, Elwynn rivers/lakes, Burning Steppes lava) in `2.5D` to verify `renderToTerrainTile` draping and FPS.
   - Enable the coordinate grid (`gridVisible = true`), draw a `pin` on a mountain peak (e.g. Blackrock / Ironforge ridge) and a `rect`, save an annotation, inspect it via `mise run annotations` and `GET /api/annotations/:id/snapshot.png` (confirming `camera.mode === "3d"`, `pitch > 0`, and composited 2.5D PNG snapshot), then resolve/delete the test annotation.

## Non-regression
- [ ] In `2D` mode (`pitch: 0`), Kalimdor, Zephras Isle, Eastern Kingdoms, animated water/liquids, Maelstrom, continent picker, coordinate grid, and review annotations behave identically to before this change.
- [ ] `GET /api/health` and `GET /api/maps` payloads remain unchanged.
- [ ] `web/src/map/world-map.ts` remains the single MapLibre integration boundary (no MapLibre imports in Svelte components or pure geometry/context modules).
