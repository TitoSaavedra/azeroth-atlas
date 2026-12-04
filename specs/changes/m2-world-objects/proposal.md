# Change: m2-world-objects

## Why
Currently `/tiles/3d/{wx}_{wy}.wmb` (`WMB2`) contains only WMO buildings (`MODF`). Across Azeroth, Kalimdor, and Zephras Isle, iconic world structures and landmarks are placed as `MDDF` M2 doodads rather than WMOs: Mirage Raceway stands, carts, and tents in Shimmering Flats; huts, tents, watchtowers, and cranes in Orgrimmar; boats, docks, sheds, windmills, statues, and forest canopies across Elwynn, Stranglethorn, Duskwood, and Kalimdor.

In addition, MapLibre's `TERRAIN_EXAGGERATION = 0.55` scales `z_yards` in `buildings-layer.ts` identically to the Terrain-RGB DEM (`z_yards * 0.55 / WORLD_EXTENT_YARDS`). While this keeps structures grounded on hillsides, it squashes vertical building, monument, tower, and tree heights to `55%` of their true 1:1 proportions (noticeable on the Dark Portal, towers, huts, and tall trees).

Extending `wowmap-import buildings` to parse `_obj0.adt` `MDDF` + chunked `M2` (`MD21`/`MD20`/`SFID`/`TXID`) + `.skin` files and bake large M2 world objects (`>= 4.5` yards) into the existing per-ADT `WMB2` tiles—while applying `1 / 0.55` vertical height compensation above `anchor_z` for M2s and non-mega-city WMOs—completes the 3D world silhouette across all 3 maps with zero changes to the WebGL2 renderer (`buildings-layer.ts`).

## What changes
- **Client M2 & `MDDF` parser (`importer/src/wowread/m2.py`):**
  - Parse `_obj0.adt` `MDDF` placements (36 bytes `<II3f3fHH`, supporting `flags & 0x0040` FileDataID mode verified in build `1.60.1.71139` plus `MMDX`/`MMID` string-table fallback when clear), preserving `unique_id`, FileDataID / path, `position`, `rotation_deg`, `scale`, and `flags`.
  - Parse modern chunked `M2` files using forward 4-byte ASCII chunk IDs (`MD21` wrapping `MD20`, `SFID`, `TXID`, and `LDV1`, with raw `MD20` fallback), extracting `M2Vertex` (`48` bytes: `pos`, normals, `uv1`), `M2Texture` / `tex_lookup`, and `TXID` FileDataIDs.
  - Parse `.skin` files (`SKIN` magic, vertex indirection `skin_vertices` + `LDV1` `boneCountMax` LOD vertex base offset, `skin_indices`, `M2SkinSection` 48-byte submeshes, and 24-byte `M2Batch` entries mapping `skinSectionIndex` and `textureComboIndex` -> `tex_lookup` -> `TXID`).
  - Provide `mddf_to_world_coords` applying the verified `(lx, ly, lz)` -> `(ly, lz, lx)` swizzle, `Ry(ry) @ Rx(rx) @ Rz(rz)` Euler rotation, `MDDF.position` translation, and `/ ADT_SIZE_YARDS` normalization matching `modf_to_world_coords`.
- **M2 world-object baking & 1:1 height compensation (`importer/src/wowmap_import/buildings.py`):**
  - Scan `_obj0.adt` `MDDF` entries alongside `MODF`, deduplicating M2 placements across ADTs by `unique_id`.
  - Filter out particle/FX-only M2s (`nVertices == 0` or empty indices), 2-triangle flat billboards, and small props by checking the actual referenced skin vertex bounding-box extent (`max_extent * scale >= DEFAULT_MIN_M2_EXTENT_YARDS = 4.5` yards, rather than `MD20.bounding_box` which inflates animated birds/butterflies).
  - Prefer the lowest-poly non-empty LOD skin from `SFID` (honoring `LDV1` `boneCountMax` vertex offset, falling back to LOD0 if out of range), simplify skins exceeding `CLUSTERING_MIN_TRIANGLES` (`200`) via existing UV-preserving grid clustering (`1.0` yd), decode/cache diffuse BLP average RGB + export `512px` RGB WebP textures to `/tiles/3d/tex/{fdid}.webp`, and merge into the exact same per-ADT `WMB2` files and `/tiles/3d/index.json` alongside WMOs.
  - Compensate vertical proportions for `TERRAIN_EXAGGERATION = 0.55`: for M2 placements and non-mega-city WMO placements (`max(dx, dz) < MEGA_WMO_EXTENT_YARDS = 250.0`), anchor at `anchor_z = max(MIN_BUILDING_Z_YARDS, entry.position[1] - z_offset)` and encode `z_adj > anchor_z` as `anchor_z + (z_adj - anchor_z) / TERRAIN_EXAGGERATION` (`z_adj <= anchor_z` stays unboosted so foundations/roots stay grounded in the DEM). Mega-city WMOs (`>= 250.0` yards, e.g. Stormwind, Ironforge, Orgrimmar) remain unboosted so multi-elevation districts stay flush on hills and canals.
  - Extend `BuildingsStats` and `buildings.summary` JSON logs / OpenTelemetry attributes with M2 counters (`mddf_entries`, `unique_m2s`, `m2_skipped_small`, `m2_errors`).
- **Unit tests (`importer/tests/test_m2.py`, `importer/tests/test_buildings.py`):**
  - Add synthetic-byte tests covering `MDDF`, chunked `M2` (`MD21`/`SFID`/`TXID`/`LDV1`), `.skin` vertex/batch/texture resolution, `mddf_to_world_coords`, M2 extent filtering, deduplication, and 1:1 height compensation vs mega-city exemption.
- **Full 3-map re-bake (`0`, `1`, `2991`):**
  - Re-bake all 3 supported maps (`azeroth`, `kalimdor`, `2991`) with `wowmap-import buildings --all`.

## Affected capabilities
- `client-import` (modified): add `wowread/m2.py`, extend `wowmap_import/buildings.py` with M2 world-object baking and 1:1 height compensation, and re-bake maps `0`, `1`, and `2991`.

## Out of scope
- Any changes to `web/` (`buildings-layer.ts`, `buildings-format.ts`, `Caddyfile`) or `api/` (`WMB2` and `index.json` formats stay 100% unchanged).
- Dynamic/animated M2 skeletal poses, particle emitters, ribbon trails, or small clutter (`< 4.5` yards such as grass, pebbles, bottles, plates, and critters).
- Per-triangle DEM raycasting for mega-city WMOs (`>= 250.0` yards); mega-cities stay unboosted to preserve hillside/canal contact.
