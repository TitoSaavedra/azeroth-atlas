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

## Capability: map-viewer (modified)

### Added / changed requirements
- `/api/maps` also returns `worldX` and `worldY` for each map, and the world size (128 ADTs, max zoom 7).
- The map shows the whole world pyramid as one raster source.
  - Zoom out goes down to z0, so the owner can see every imported continent at once.
  - Panning is limited only to the world square plus a margin.
- The continent picker offers World, Kalimdor and Eastern Kingdoms, with i18n labels. Choosing one flies the camera
  there (`flyTo`, about 1.2 s, eased). It never jumps.
- Every camera change from the UI is animated, and the animations honor `prefers-reduced-motion` (instant moves when
  it is set).

### Added scenarios
- **Given** both continents were imported, **when** the owner zooms all the way out, **then** Kalimdor and the
  Eastern Kingdoms show together, side by side.
- **Given** the world view, **when** the owner picks Kalimdor, **then** the camera flies smoothly to fit Kalimdor.
