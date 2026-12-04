# Tasks: m2-world-objects

## Group 1: CASC verification & M2 parser (`wowread/m2.py`)
- [x] Probe `_obj0.adt` `MDDF`, chunked `M2` (`MD21`/`MD20`/`SFID`/`TXID`/`LDV1`), and `.skin` files in client build `1.60.1.71139` (`kalimdor` Shimmering Flats & Orgrimmar, `azeroth` Goldshire & Blasted Lands, `2991` Zephras) to confirm exact offsets, `0x0040` FileDataID flag, `LDV1` `boneCountMax` LOD vertex offset, `M2Batch` -> `TXID` resolution, and extent threshold (`4.5` yards).
- [x] Implement `importer/src/wowread/m2.py` (stdlib + NumPy only, full Google-style docstrings and strict typing): `MddfEntry`, `M2Mesh`, `parse_obj0_mddf`, `parse_m2`, `parse_skin`, and `mddf_to_world_coords`.
- [x] Add unit tests in `importer/tests/test_m2.py` using synthetic binary payloads only, covering `MDDF` (`0x0040` and `MMDX`/`MMID` fallback), forward-chunked `MD21`/`SFID`/`TXID`/`LDV1` vs legacy `MD20`, `.skin` vertex/batch/texture mapping, and `mddf_to_world_coords` swizzle/rotation/scale.

## Group 2: M2 world-object baking & 1:1 height compensation (`wowmap_import/buildings.py`)
- [x] Extend `importer/src/wowmap_import/buildings.py` to scan `_obj0.adt` `MDDF` alongside `MODF`, deduplicate M2s by `unique_id`, filter by referenced-vertex extent (`>= 4.5` yards) and non-billboard geometry, select lowest-poly valid LOD skin, simplify high-poly skins (`> 200` tris), export `512px` RGB WebP textures from `TXID`, and bucket M2 triangles into the same `WMB2` tiles alongside WMOs.
- [x] Add 1:1 vertical height compensation (`anchor_z + (z_adj - anchor_z) / 0.55` for `z_adj > anchor_z`) in `buildings.py` for all M2 placements and non-mega-city WMOs (`max(dx, dz) < 250.0` yards), keeping mega-city WMOs (`>= 250.0` yards) and subterranean roots/foundations unboosted.
- [x] Add unit tests in `importer/tests/test_buildings.py` covering `MDDF` `unique_id` deduplication, M2 vertex-extent filtering (excluding tiny props and animated-orbit critters), combined WMO+M2 `WMB2` baking, and 1:1 height compensation vs mega-city exemption.
- [x] Run `mise run test` and `mise run check` (including ruff/pydoclint/pyright) and confirm 0 errors.

## Group 3: Full 3-map re-bake & live visual validation
- [x] Run `wowmap-import buildings --all` against the read-only client to re-bake `WMB2` tiles, WebP textures, and `/tiles/3d/index.json` for maps `0`, `1`, and `2991`.
- [x] Validate in the browser (`http://127.0.0.1:3100`) at `pitch: 52°..60°`: Shimmering Flats (Mirage Raceway tents/carts/bones), Orgrimmar (towers/huts/tents/trees), Elwynn / Goldshire (trees/sheds/boats/1:1 inn & towers), Dark Portal (1:1 monument proportions), and Stormwind/Ironforge (mega-cities still flush on hills/canals), with zero console or network errors.
