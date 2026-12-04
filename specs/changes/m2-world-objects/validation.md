# Validation: m2-world-objects

## Acceptance checks
- [ ] **M2 & `MDDF` parser (`wowread/m2.py`):** Synthetic unit tests in `importer/tests/test_m2.py` pass for `MDDF` (`0x0040` and `MMDX`/`MMID` fallback), forward-chunked `MD21`/`SFID`/`TXID`/`LDV1` and legacy `MD20`, `.skin` batch/texture mapping, and `mddf_to_world_coords` coordinate transform.
- [ ] **M2 baking & filtering (`buildings.py`):** M2 placements deduplicate by `unique_id`, skip `< 4.5`-yard props, FX-only (`nVertices == 0`) models, 2-triangle billboards, and animated critters whose mesh extent is `< 4.5` yards, and bake into existing `WMB2` tiles with `512px` RGB WebP textures and updated `BuildingsStats` telemetry.
- [ ] **1:1 vertical proportions:** Non-mega-city WMOs (`< 250` yd horizontal extent) and all baked M2s anchor cleanly on the DEM at `anchor_z` and render at true 1:1 vertical proportions above `anchor_z` (Dark Portal, towers, Goldshire Inn, Mirage Raceway, trees), while mega-city WMOs (`>= 250` yd: Stormwind, Ironforge, Orgrimmar) remain flush across multi-elevation hills and canals.
- [ ] **Full 3-map bake (`--all`):** `wowmap-import buildings --all` completes across maps `0`, `1`, and `2991` with zero fatal errors, updating `maps.imported_at` when `write_db=True` and leaving `web/src/map/buildings-layer.ts` unchanged.
- [ ] **Static checks & test suites:** `mise run test`, `mise run check`, and `mise run check-specs` pass with `0` errors and `0` warnings.

## How to verify
1. **Static & unit checks:**
   - `mise run test`
   - `mise run check`
   - `mise run check-specs`
2. **Re-bake all 3 maps & start stack:**
   - `docker compose --profile import run --rm --build importer buildings --all`
   - `mise run up`
3. **Browser visual inspection (`http://127.0.0.1:3100`):**
   - Check **Shimmering Flats** (Kalimdor `34_43..37_45`), **Orgrimmar** (`36_23..38_25`), **Goldshire / Elwynn** (Eastern Kingdoms `32_49`), **Blasted Lands / Dark Portal**, and **Zephras Isle**: confirm trees, tents, carts, huts, towers, and boats render grounded on DEM terrain with natural 1:1 vertical height.
   - Check **Stormwind** and **Ironforge** to confirm mega-cities remain flush on sloping terrain and canals with zero floating districts.

## Non-regression
- [ ] Existing `WMB2` binary layout (`16`-byte header, `12`-byte batches, `28`-byte vertices) and `/tiles/3d/index.json` schema remain unchanged; `web/src/map/buildings-layer.ts` requires no modifications.
- [ ] `wowmap-import terrain` and `wowmap-import dem` pipelines continue functioning unchanged.
- [ ] `wowread/m2.py` introduces zero dependencies beyond the Python standard library and NumPy.
