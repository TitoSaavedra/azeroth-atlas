# Spec Delta: buildings-lod

## 1. Tile Index & Formats (`tiles/3d/index.json`)

- Extend `index.json` with optional `lod0`: `[{ mapId, file: "{mapId}_lod0.wmb", bytes }]` and per-tile `hiFile?: string` (`"{x}_{y}_hi.wmb"`).
- Backward compatible: if `lod0` or `hiFile` is absent, `BuildingsLayer` falls back to LOD 1 (`WMB2`) only.

## 2. Importer (`importer/src/wowmap_import/buildings.py`)

- **LOD 0 baker:** decimate/merge major WMO/city placements per map into `{mapId}_lod0.wmb` (flat-shaded, no textures, ~10–40 tris/building).
- **LOD 2 baker:** export full-detail WMO/M2 geometry into `{x}_{y}_hi.wmb` for tiles with dense/landmark structures.

## 3. Web (`web/src/map/buildings-layer.ts`)

- **Zoom < 5.0:** render `lod0` continent silhouettes (no per-ADT fetches, no texture fetches).
- **Zoom 5.0–7.5:** render LOD 1 (`WMB2`) for visible viewport tiles only.
- **Zoom >= 7.5:** render LOD 2 (`hiFile`) for the 2–4 ADTs nearest to the camera center, falling back to LOD 1 for farther visible tiles until LOD 2 finishes uploading.
