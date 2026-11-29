# Change: world-layout

## Why
The owner wants to zoom out freely and see **both continents at once** (Kalimdor and the Eastern Kingdoms), with
smooth animations. In the client every continent has its own 64 × 64 ADT grid, so we need one shared "world" plane
that places them side by side, as the in-game world map does. The 3D prototype (roadmap Phase 1b) builds on this same
plane, so it comes first.

## What changes
- **Importer:**
  - also imports Kalimdor (map 1);
  - places every continent's ADTs on one world grid of 128 × 128 ADTs, using a layout table of our own: Kalimdor to
    the west, the Eastern Kingdoms to the east;
  - builds a single world pyramid (z 0 to 7, where z7 = one ADT).
- **DB/API:** `maps` gets each continent's world offset, and `/api/maps` returns it.
- **Web:**
  - one world map: zoom out is not clamped to one continent, so both are visible together;
  - a continent picker (World / Kalimdor / Eastern Kingdoms) with an animated camera flight;
  - smooth animated zoom to a continent on a double-click on its label (es/en).

## Affected capabilities
- `client-import` (modified): multi-map import and the world pyramid.
- `map-viewer` (modified): the world view, the continent picker and animations.

## Out of scope
- Zephras Isle (map 2991). Its WDT is not in the community listfile, so finding it needs DB2 reading. It is a later
  change.
- Animated water, 3D, and pins.
