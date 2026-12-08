# Spec delta: clean-map-style

## Capability: map-viewer

### Added
- **Map style presets (`web/src/state/map-style.ts`, `TopBar.svelte`):**
  - A localized (`es`/`en`) `Style` control in the Options popover switches between `Map` (`"clean"`, default) and
    `Realistic` (`"realistic"`). The choice is remembered in `localStorage` (`wowmap.style`), falling back to `clean`
    when storage is unavailable or holds an unknown value.
  - The clean style:
    - draws 3D buildings with flat per-vertex average material colours instead of baked textures, without fetching
      building textures or their mipmaps;
    - forces foliage/tree batches off (the Trees row is disabled with a localized hint) while keeping the manual
      value for the realistic style;
    - calms the liquid shader (faded coastal surf/foam, lake glints, river foam and Maelstrom foam band; palette,
      bathymetry and flow stay);
    - uses a softer hillshade (`hillshade-exaggeration: 0.09`, `hillshade-shadow-color: rgba(10, 16, 26, 0.20)`).
  - The realistic style restores baked textures, foliage (when the Trees toggle is on), full liquid detail and the
    `0.14` / `rgba(10, 16, 26, 0.32)` hillshade.
  - Terrain exaggeration stays `0.55` in both styles so building foundations stay flush with the DEM.
  - The FPS badge starts hidden; the Options toggle still shows it.

### Modified
- **Buildings layer controls:** `createBuildingsLayer` accepts `flatShading`, exposed as `setFlatShading(flat)`.
- **Water layer controls:** `createWaterLayer` accepts `calm`, exposed as `setCalm(calm)`, driven by the `u_detail`
  uniform.
- **World map handle:** `setMapStyle(style)` applies the building, water and hillshade treatment and is idempotent.

## Scenario
- **Given** a first visit, **when** the viewer opens, **then** the Map (clean) style is active: buildings are flat
  coloured, no trees are drawn, water is calmer, the hillshade is soft and the FPS badge is hidden.
- **Given** the clean style, **when** the owner picks `Realistic`, **then** building textures stream in, foliage
  appears (if enabled), liquids recover their full detail and the hillshade strengthens, and the choice survives a
  reload.
- **Given** the realistic style, **when** the owner switches back to `Map`, **then** texture uploads are skipped,
  foliage is hidden, the liquids calm down and the hillshade softens without rebuilding the map or reloading tiles.
