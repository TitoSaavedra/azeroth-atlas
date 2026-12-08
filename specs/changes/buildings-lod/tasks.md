# Tasks: buildings-lod

## Milestone 1 — LOD 0 Continent Silhouettes
- [x] Extend `index.json` schema and `buildings-format.ts` to support `lod0` continent files.
- [ ] Implement LOD 0 silhouette baker in `importer/src/wowmap_import/buildings.py`.
- [x] Render `lod0` in `buildings-layer.ts` at zoom < 5.0 with zero texture fetches.

## Milestone 2 — LOD 2 Near High-Resolution
- [ ] Implement `{x}_{y}_hi.wmb` high-detail baker in `importer/src/wowmap_import/buildings.py`.
- [ ] Add camera-proximity LOD 1 ↔ LOD 2 selection (2–4 nearest ADTs) in `buildings-layer.ts`.

## Milestone 3 — Verification & Archive
- [ ] Add unit tests in `importer/tests/test_buildings.py` and `web/test/buildings-layer.test.ts`.
- [ ] Run `mise run test`, `mise run check` and Playwright E2E, then validate visually and archive.
