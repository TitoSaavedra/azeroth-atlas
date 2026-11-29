# Findings: best technique for a "Google Maps of WoW" 3D view

Date: 2026-11-29. Status: **decision deferred**. On 2026-11-29 the owner chose to focus on the 2D map and its
animations first.

## Recommendation: one MapLibre GL map that tilts (candidate A)
- **What it is:** MapLibre v6 is the only renderer and the only camera.
  - The terrain relief is a `raster-dem` source baked from the ADT heights. It adds hillshade too.
  - Water, buildings and effects are custom WebGL/three.js layers that share MapLibre's GL context.
  - Pins and routes are native MapLibre layers.
- **Why there are no jumps:** going from 2D to 3D is the same camera changing pitch (`easeTo` / `flyTo`). There is no
  view switch.
- **Use a flat projection, not Web Mercator.** On Web Mercator the relief would stretch with latitude, up to about
  11.5× near the poles. MapLibre 6.18 has `addProjection` (a planar CRS) and a pre-registered `'identity'` projection.
  Both were checked in the installed `dist/maplibre-gl.d.ts` and `src/geo/projection/projection_crud.ts`.
- **Water in 3D:** a custom-layer shader with a `time` uniform, draped on the terrain through
  `renderToTerrainTile` (experimental, present in 6.18).
- **Pins in 3D:** `symbol-height-offset` lifts symbol pins over the terrain (present in 6.18).

## Rejected
- **B, 3D Tiles:** adds little, because the ADT grid is already a quadtree. Baking it is awkward.
- **C, deck.gl:** its layers don't drape on MapLibre terrain, and running two terrains would conflict.
- **D, CesiumJS:** its 2D/3D switch is a scene morph, it assumes an ellipsoid world, and it is heavy. It has the best
  built-in water.
- **E, pure three.js:** full control, but all the 2D map behavior would have to be rebuilt. Kept only as the fallback.

## Gates to prototype before committing to A
1. The planar or identity CRS renders the existing tiles correctly when panning, zooming and pitching, at a good fps.
2. The `raster-dem` baked from ADT heights gives the same relief everywhere (no latitude stretch).
3. A three.js building on the terrain at pitch 60 has correct depth against the terrain (see MapLibre issue #3797).
4. Animated water holds 60 fps with a whole continent visible.
5. Pitch above 60 has no rendering artifacts.
6. GeoJSON pins and routes work under the chosen CRS.

## Importer bakes A would need
- `dem/{mapId}/{z}/{x}/{y}.png`: lossless terrain-RGB, 512 px, about 60-200 KB per z6 tile (unverified estimate).
- `water/{mapId}/...`: a water mask and level per ADT (also needed for the animated 2D water).
- `3d/{mapId}/{x}_{y}.glb`: low-poly buildings.
