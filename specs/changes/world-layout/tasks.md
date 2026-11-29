# Tasks: world-layout

## Group 1: importer
- [ ] Add Kalimdor (map 1). Check its WDT and MAID through the listfile, the same way as map 0.
- [ ] A world layout table with non-overlapping offsets, plus a check for overlaps.
- [ ] World pyramid: write z7 per ADT at its world cell, and rebuild only the touched parents from the tiles on disk.
- [ ] Add `--all`, remove the old `terrain/{mapId}` folder, and store `world_x` and `world_y` in the `maps` upsert.
- [ ] Unit tests: layout offsets and the overlap check, world cell math, and planning the parents of the touched cells.

## Group 2: DB/API/web
- [ ] Migration `002_world_offsets.sql` (`world_x`, `world_y`) and the API DTO fields, plus the world size.
- [ ] Web: one world raster source, zoom out to z0, loose bounds, a continent picker with `flyTo`, and
      `prefers-reduced-motion`.
- [ ] i18n es/en for the picker. Unit tests for the world geometry (world cell ↔ lng/lat, continent bounds).

## Group 3: run + review
- [ ] `mise run import` with `--all`, then the owner reviews both continents and the animations.
