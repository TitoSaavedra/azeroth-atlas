# Tasks: world-layout

## Group 1: importer
- [x] Add Kalimdor (map 1). Check its WDT and MAID through the listfile, the same way as map 0.
- [x] A world layout table with non-overlapping offsets, plus a check for overlaps.
- [x] World pyramid: write z7 per ADT at its world cell, and rebuild only the touched parents from the tiles on disk.
- [x] Add `--all`, remove the old `terrain/{mapId}` folder, and store `world_x` and `world_y` in the `maps` upsert.
- [x] Unit tests: layout offsets and the overlap check, world cell math, and planning the parents of the touched cells.

## Group 2: DB/API/web
- [x] Migration `002_world_offsets.sql` (`world_x`, `world_y`) and the API DTO fields, plus the world size.
- [x] Web: one world raster source, zoom out to z0, loose bounds, a continent picker with `flyTo`, and
      `prefers-reduced-motion`.
- [x] i18n es/en for the picker. Unit tests for the world geometry (world cell ↔ lng/lat, continent bounds).

## Group 2b: animated water (added on 2026-11-29 by the owner)
- [x] `wowread`: parse the `MH2O` chunk of each ADT root into a 128 × 128 liquid cell map. Unit tests with synthetic
      chunks: instances with and without an exists bitmap, offsets, several layers, liquid type ids and format errors.
- [x] Importer: classify the liquid types, make the water cells of each z7 tile transparent with a feathered edge
      (magma and slime stay opaque), keep alpha through the pyramid, and log the liquid counts. Unit tests for the
      transparency and the feather.
- [x] Web: `map/water-layer.ts`, a MapLibre custom layer with the procedural water shader below the tiles, animated at
      30 to 60 fps (45 by default), paused in hidden tabs, one static frame with `prefers-reduced-motion`. The timing
      rules are pure (`map/water-timing.ts`) and unit-tested.
- [ ] Re-run the import, rebuild the web app, and check the coastlines in a stitched preview.

## Group 3: run + review
- [ ] `mise run import` with `--all`, then the owner reviews both continents and the animations.
