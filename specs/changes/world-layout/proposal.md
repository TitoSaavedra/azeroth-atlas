# Change: world-layout

## Why
The owner wants to zoom out freely and see **both continents at once** (Kalimdor and the Eastern Kingdoms), with
smooth animations. In the client every continent has its own 64 × 64 ADT grid, so we need one shared "world" plane
that places them side by side, as the in-game world map does. The 3D prototype (roadmap Phase 1b) builds on this same
plane, so it comes first.

The owner also wants to see animation now. Outside the imported ADTs the map showed black squares, where the in-game
ocean goes on. So the continents end at their real coastline, surrounded by a moving sea, and the lakes and rivers move
too.

## What changes
- **Importer:**
  - also imports Kalimdor (map 1);
  - places every continent's ADTs on one world grid of 128 × 128 ADTs, using a layout table of our own: Kalimdor to
    the west, the Eastern Kingdoms to the east;
  - builds a single world pyramid (z 0 to 7, where z7 = one ADT);
  - reads the liquid of every ADT (the MH2O chunk, parsed by `wowread`) and makes the water cells of the tiles
    transparent, with a soft edge. Magma and slime stay opaque.
- **DB/API:** `maps` gets each continent's world offset, and `/api/maps` returns it with the world description.
- **Web:**
  - one world map: zoom out is not clamped to one continent, so both are visible together;
  - a continent picker (World / Kalimdor / Eastern Kingdoms) with an animated camera flight, in the top bar;
  - an animated sea under the tiles: a procedural water shader over the world square, paused in hidden tabs and
    reduced to one still frame with `prefers-reduced-motion`.

## Affected capabilities
- `client-import` (modified): multi-map import, the world pyramid and the liquid (MH2O) transparency.
- `map-viewer` (modified): the world view, the continent picker, the animated water and the animations.

## Decisions taken while implementing
- The picker in the top bar replaces the double-click on a continent label that the first draft of this proposal
  named. The spec delta (which is binding) asks for the picker only.
- Liquid type ids are classified by the colour under their cells (see `importer/src/wowmap_import/liquid.py`). The dark
  types are treated as water; the bright red and green ones as magma and slime. Some brownish types are not yet verified
  and are listed as open items in the validation scorecard.

## Out of scope
- Zephras Isle (map 2991). Its WDT is not in the community listfile, so finding it needs DB2 reading. It is a later
  change.
- 3D water, pins, and the animated water in 3D (the 3D change comes later).
