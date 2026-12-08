# Change: buildings-lod

> Partly archived 2026-12-08: the `map-viewer` part (`BuildingsLayer` LOD selection, viewport-only fetching and the LOD 1 to LOD 2 transition) was web-only and is abandoned with the MapLibre/WebGL2 frontend (tag `archive/webgl-renderer`). The `client-import` part (baking `{mapId}_lod0.wmb` and `{x}_{y}_hi.wmb`) remains valid.

## Why

Currently, 3D buildings exist only at a single `WMB2` resolution per ADT tile. When zoomed out to continent/world scale, buildings disappear; when zooming in close, large cities and landmarks lack fine architectural detail (roofs, arches, bridges). Loading full-detail geometry across an entire continent would saturate network and GPU memory.

## What changes

Introduce a **3-tier Building LOD** system so buildings are always visible at every zoom level while keeping network and GPU usage strictly bounded to what is in view:

- **LOD 0 — Continent Landmarks & Silhouettes (zoom 2–5):**
  - One compact file per continent (`{mapId}_lod0.wmb`, ~100–200 KB) containing ultra low-poly silhouettes (~10–40 tris per major structure: cities, castles, walls, towers) with flat vertex/material shading and zero texture fetches.
  - Loaded immediately so major landmarks remain visible even at maximum zoom-out.
- **LOD 1 — Mid-range Low-Poly (`WMB2`, zoom 5–7.5):**
  - Existing per-ADT `.wmb` tiles (~100–400 tris per building) fetched strictly on demand for tiles intersecting the current viewport.
- **LOD 2 — Near High-Resolution (`WMB2-hi`, zoom 7.5+):**
  - High-detail per-ADT `.wmb-hi` tiles (~1,000–5,000 tris per building with full WMO/M2 sub-meshes and WebP textures), fetched only for the 2–4 ADTs closest to the camera with smooth zoom/distance transition from LOD 1.

## Affected capabilities

- `client-import` (modified): bake `{mapId}_lod0.wmb` and `{x}_{y}_hi.wmb` alongside existing `WMB2` tiles.
- `map-viewer` (modified): `BuildingsLayer` selects LOD 0 / LOD 1 / LOD 2 by zoom and camera proximity with viewport-only fetching.

## Out of scope

- Dynamic interior streaming or indoor/dungeon geometry.
- Real-time shadow maps for LOD 0 silhouettes.
