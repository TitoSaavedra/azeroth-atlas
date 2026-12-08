# Tasks: chunk-packing

- [x] Implement `pack_wmb_4x4_chunks` in `importer/src/wowmap_import/buildings_chunks.py` and unit tests (`importer/tests/test_buildings_chunks.py`).
- [x] Extend `buildings-format.ts` and `buildings-layer.ts` to prefer `chunks` over per-ADT `tiles`.
- [x] Run `pack_wmb_4x4_chunks` on local `tiles/3d` volume and verify `<= 4` `GET` requests per viewport pan.
