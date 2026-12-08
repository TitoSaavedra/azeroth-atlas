# Spec Delta: chunk-packing

## 1. Index (`tiles/3d/index.json`)

- Optional `chunks` array: `[{ cx, cy, wxMin, wyMin, wxMax, wyMax, file: "chunk_{cx}_{cy}.wmb", triangles, bytes }]`.

## 2. Importer (`importer/src/wowmap_import/buildings_chunks.py`)

- `pack_wmb_4x4_chunks(tiles_dir, chunk_size=4)` groups `tiles` by `(wx // 4, wy // 4)` and merges all `WMB2` batches by `texture_fdid` into `chunk_{cx}_{cy}.wmb`.
