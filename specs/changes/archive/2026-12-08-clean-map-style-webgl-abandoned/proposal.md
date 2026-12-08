# Change: clean-map-style

> Archived 2026-12-08: web-renderer-only change for the MapLibre GL JS / WebGL2 frontend (tag `archive/webgl-renderer`), abandoned with it.

## Why
The viewer now renders every baked detail at once: photo-textured WMO/M2 buildings, dense M2 foliage, animated coastal
surf and a strong hillshade. The owner reviewed it and said it no longer reads as a 2.5D map ("mucho detalle"): the
scene looks like a miniature/diorama rather than a cartographic relief map.

The fix is a visual preset, not new data: a **Map** style (clean, default) that keeps the 2.5D relief and building
silhouettes but uses flat material colours, hides foliage, calms the liquids and softens the hillshade, while the
**Realistic** style preserves today's look. No re-bake is needed.

## What changes
- **Style state (`web/src/state/map-style.ts`, `map-view.svelte.ts`):**
  - Add `MapStyle = "clean" | "realistic"` with a persisted localStorage choice, defaulting to `"clean"`.
  - In the clean style, effective tree visibility is forced off; the manual `treesVisible` value is kept for the
    realistic style.
  - The FPS badge starts hidden.
- **Options menu (`TopBar.svelte`, i18n `es`/`en`):**
  - Add a `Style: Map / Realistic` segmented control at the top of the Options popover.
  - Show the Trees row disabled (with a hint) while the clean style is active.
- **Buildings layer (`buildings-layer.ts`):**
  - Add `flatShading` (option + `setFlatShading`). When true, skip texture fetches/bindings and draw the existing
    per-vertex average material colours, keeping the same lighting and city-liquid classification.
- **Water layer (`water-layer.ts`):**
  - Add a `u_detail` uniform (option `calm` + `setCalm`) that fades coastal surf/foam, lake glints, river foam streaks
    and the Maelstrom foam band; palette, bathymetry and flow remain.
- **Map style wiring (`world-map.ts`, `WorldMap.svelte`, `App.svelte`):**
  - `setMapStyle` toggles flat buildings, calm water and the hillshade intensity
    (clean `0.09` / `rgba(10,16,26,0.20)`, realistic `0.14` / `rgba(10,16,26,0.32)`).
  - Terrain exaggeration stays `0.55` in both styles so buildings remain flush with the DEM.
- **Tests:** unit tests for the style persistence/validation and for flat shading (no texture fetch, batches still
  drawn, textures resume when disabled).

## Affected capabilities
- `map-viewer` (modified): new map style preset with clean defaults, Options control, flat building shading, calmer
  liquids and softer hillshade.

## Out of scope
- Re-baking terrain tiles, textures or the DEM; the clean style is a runtime treatment only.
- Simplifying the terrain raster or replacing the painted map with a vector/parchment style.
- Removing the realistic style: it stays available in Options.
- Filtering small building/prop batches by size (the importer already drops small/billboard M2 props).
