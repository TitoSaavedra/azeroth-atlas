# Change: chunk-packing

> Partly archived 2026-12-08: the web part (`buildings-layer.ts` consuming `chunks` from `index.json`) was web-only and is abandoned with the MapLibre/WebGL2 frontend (tag `archive/webgl-renderer`). The `client-import` part (the `pack_wmb_4x4_chunks` packer and the `chunks` array in `index.json`) remains valid.

## Why

Zooming into a zone currently triggers 30–60 separate HTTP `GET` requests (per-ADT `.wmb`, per-ADT `.wti`, and individual `.webp` textures). Packing adjacent `4×4` ADTs into super-tile chunks reduces network requests and GPU draw calls by up to 16× while keeping initial load under 20 MB via `world_lod0.wmb`.

## What changes

- **4×4 Building Chunks (`chunk_{cx}_{cy}.wmb`):**
  - Merge up to 16 `.wmb` tiles per `4×4` ADT cell into a single `WMB2` file, grouping batches by `texture_fdid`.
  - Expose optional `chunks` array in `tiles/3d/index.json` alongside `lod0` and `tiles`.
- **Web (`buildings-layer.ts`):**
  - Prefer `chunks` when present in `index.json` for `zoom >= BUILDINGS_LOD0_MAX_ZOOM`, falling back to `tiles` if absent.

## Affected capabilities

- `client-import` (modified): `pack_wmb_4x4_chunks` super-tile packer.
- `map-viewer` (modified): `BuildingsLayer` consumes `chunks` when available.

## Out of scope

- Packing `.wti` foliage or `.webp` texture atlases (follow-up milestone).
