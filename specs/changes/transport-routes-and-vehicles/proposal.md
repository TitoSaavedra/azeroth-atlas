# Change: transport-routes-and-vehicles

> Partly archived 2026-12-08: the dashed, hover-animated route layer (`web/src/map/transport-layer.ts`) was web-only and is abandoned with the MapLibre/WebGL2 frontend (tag `archive/webgl-renderer`). The follow-up low-poly vehicle extraction from `_forever_` (importer) remains valid.

## Why

Players need to see flight paths, boat routes and zeppelin routes on the map with clear directional feedback on hover, plus low-poly boat and zeppelin models at docks/towers.

## What changes

- **Dashed animated route layer (`web/src/map/transport-layer.ts`):**
  - Renders `flight`, `boat`, and `zeppelin` routes as dashed lines with directional arrows (`➤`).
  - Hovering a route highlights it and animates its dash/arrow state.
- **Low-poly vehicles (follow-up milestone):**
  - Extract low-poly boat and zeppelin `WMB2` meshes from `_forever_` and place them at OpenMap `Places.lua` dock/tower coordinates.
