# Spec delta: world-layout

## Capability: client-import (modified)

### Added / changed requirements
- Supported maps: 0 (`azeroth`, Eastern Kingdoms) and 1 (`kalimdor`, Kalimdor).
- **World layout:** a layout table in the importer gives each map an integer world offset in ADTs (`world_x`,
  `world_y`). A continent's ADT (x, y) lands on world cell (x + world_x, y + world_y) of a 128 × 128 world grid.
  - The layout is ours. It places Kalimdor west and the Eastern Kingdoms east, at about the same height, with a sea
    gap between them, like the in-game world map.
  - Continents must never overlap. The importer checks this and fails loudly if they do.
- **World tiles:** `/tiles/world/{z}/{x}/{y}.webp`, 512 px.
  - At z7, one tile is one world cell (one ADT).
  - z6 to z0 merge 2 × 2 tiles, and z0 is the whole world.
  - Importing a map rewrites its z7 tiles, then rebuilds only the parents it touched, reading any other map's z7
    tiles already on disk. One continent can be re-imported without losing the other.
- `wowmap-import terrain --map-id <id>` imports one map. `--all` imports every supported map.
- The `maps` row also stores `world_x` and `world_y`.
- Replaced: the per-map `/tiles/terrain/{mapId}/...` pyramid. The importer deletes the old folder.

### Added: liquid transparency (animated water)
- **Liquid parsing (`wowread`):** the `MH2O` chunk of each ADT root file is parsed into a 128 × 128 cell map (one cell
  per 1/16 of an ADT, which is 8 × 8 per map chunk). Each cell holds the liquid type id of the instance that covers it,
  or "no liquid". The parser honours instance rectangles and exists bitmaps, and it only parses bytes.
- **Transparency (importer):** in every z7 tile, water cells become transparent. The cell map is upscaled to 512 px and
  blurred by 2 px, so the coast fades. Only the types in `TRANSPARENT_LIQUID_TYPES` are transparent. Magma, slime and
  any unlisted type stay opaque. ADTs without `MH2O` stay opaque, and missing ADTs stay absent (transparent).
- The pyramid keeps the alpha channel when it merges tiles (WebP with alpha).
- The import logs, per run: ADTs with liquid, ADTs without, liquid cells, transparent cells, cells per liquid type id,
  and liquid read errors (each one is a warning, the tile stays opaque).

## Capability: map-viewer (modified)

### Added / changed requirements
- `GET /api/maps` returns `{ world, maps }`:
  - `world` has the world size (128 ADTs), the zoom range (0 to 7), the tile size (512 px) and `importedAt`, the newest
    import of any map (null when nothing was imported);
  - each map also has `worldX` and `worldY`, which are null for a map imported before the world layout.
- The map shows the whole world pyramid as one raster source.
  - Zoom out goes down to z0, so the owner can see every imported continent at once.
  - On load the camera fits the continents together, so the owner sees land at once. The World choice fits them too.
  - Panning is limited to the world square, inset 10 degrees from the antimeridian on each side (MapLibre pins the
    view to 180 degrees when the limit is about 360 degrees wide or wider).
- The continent picker offers World, Kalimdor and Eastern Kingdoms, with i18n labels, in the top bar. Choosing one flies
  the camera there (about 1.2 s, eased). It never jumps.
- **Animated water:** a WebGL custom layer draws a procedural water shader over the whole viewport, below the tiles, so
  the sea fills the view at every zoom, pan and rotation. The shader maps each pixel back to world coordinates, so the
  pattern stays anchored to the world, and it samples in world-cell units, so it is the same at every zoom with no seams
  between tiles.
  - The animation repaints at 45 fps by default, within 30 to 60 fps.
  - It pauses while the tab is hidden.
  - With `prefers-reduced-motion`, it draws one static frame and stops.
- Every camera change from the UI is animated, and the animations honor `prefers-reduced-motion` (instant moves when
  it is set).

### Added scenarios
- **Given** both continents were imported, **when** the owner zooms all the way out, **then** Kalimdor and the
  Eastern Kingdoms show together, side by side.
- **Given** the world view, **when** the owner picks Kalimdor, **then** the camera flies smoothly to fit Kalimdor.
- **Given** an ADT with ocean, **when** the owner looks at its coast, **then** the sea is the animated water, and the
  land is the minimap.
- **Given** the owner has reduced motion set, **when** the world is shown, **then** the water is one still frame.
