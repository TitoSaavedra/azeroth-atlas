# Change: transport-routes-and-vehicles

## Why

Players need to see flight paths, boat routes and zeppelin routes on the map with clear directional feedback on hover, plus low-poly boat and zeppelin models at docks/towers.

## What changes

- **Dashed animated route layer (`web/src/map/transport-layer.ts`):**
  - Renders `flight`, `boat`, and `zeppelin` routes as dashed lines with directional arrows (`➤`).
  - Hovering a route highlights it and animates its dash/arrow state.
- **Low-poly vehicles (follow-up milestone):**
  - Extract low-poly boat and zeppelin `WMB2` meshes from `_forever_` and place them at OpenMap `Places.lua` dock/tower coordinates.
