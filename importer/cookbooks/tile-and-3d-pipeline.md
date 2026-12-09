# Tile, DEM, Liquid, and 3D Building Pipeline

Pipeline conventions for `importer/src/wowmap_import/` (`wowmap-import` CLI).

## CLI and module layout

Entry point: `importer/src/wowmap_import/cli.py` (installed as `wowmap-import` via `importer/pyproject.toml`).

- Subcommands: `terrain`, `liquids`, `dem`, `buildings`. Each requires `--map-id` (alias `--map`) or `--all`, plus optional `--no-db`.
- Exit codes: `0` success, `1` import or missing-migration failure, `2` usage, settings, or unknown map id error.
- Environment (`importer/src/wowmap_import/settings.py`): requires `WOW_ROOT`, `TILES_DIR`, `CACHE_DIR`; `WOW_PRODUCT` defaults to `wowf`; `DATABASE_URL` is required unless `--no-db` is passed.

| Module | Responsibility |
|---|---|
| `importer/src/wowmap_import/maps.py` | `KNOWN_MAPS` (`0` azeroth, `1` kalimdor, `2991` Isla Zephras) and `KNOWN_WDT_FDIDS` for maps absent from the listfile |
| `importer/src/wowmap_import/world.py` | Shared 128x128 ADT `LAYOUT`, `validate_layout` (non-overlapping bounds), and `excluded_adts` (Gillijim, GM Island, Zephras void border) |
| `importer/src/wowmap_import/terrain.py` | Orchestration hub combining `wowread`, HD/DEM/liquid builders, `maps_db`, and `telemetry` |
| `importer/src/wowmap_import/hd_bake.py` | Full HD 1024x1024 px per ADT terrain baker (`MCLY`/`MCAL`/`MDID` splats + `MCNR` normals + `MCCV` tint; discards terrain BLP specular alpha) and `MCNK` height/hole parsing |
| `importer/src/wowmap_import/tiles.py` | Tile math (`MIN_ZOOM=0`, `MAX_ZOOM=8`, `TILE_SIZE=512`), HD ADT 2x2 z8 WebP encoding, and parent composition |
| `importer/src/wowmap_import/pyramid.py` | Bottom-up ancestor rebuild (`z7..z0`) reading existing children from disk so importing one map preserves others |
| `importer/src/wowmap_import/pool.py` | `run_bounded` caps in-flight `ProcessPoolExecutor` jobs to bound memory |
| `importer/src/wowmap_import/liquid.py` | 7-category liquid transparency masks and chunk-resolution RGB world liquid map (R=category, G/B=unit downhill river flow, neutral 128) |
| `importer/src/wowmap_import/dem.py` | Mapbox Terrain-RGB (`offset=-10000.0`, `scale=0.1`) z7..z0 512px lossless PNG pyramid; merges parents in `float32` height-space before re-encoding |
| `importer/src/wowmap_import/buildings.py` | WMO + M2 3D mesh baking to `WMB2` tiles, 512px WebP textures, and `index.json` |
| `importer/src/wowmap_import/maps_db.py` | `upsert_map` and `touch_map_imported_at` against `maps` table (raises `MigrationMissingError` if unmigrated) |
| `importer/src/wowmap_import/telemetry.py` | Structured JSON logging, OpenTelemetry spans, W3C `traceparent` headers, and log redaction |

## Worker and atomic write invariants

- Functions submitted to `ProcessPoolExecutor` (`encode_hd_adt`, `encode_minimap`, `compose_parent` in `importer/src/wowmap_import/tiles.py`; `encode_dem_adt`, `compose_dem_parent` in `importer/src/wowmap_import/dem.py`) must remain module-level so they are picklable, taking only paths and bytes.
- Every output file (`.webp`, `.png`, `.wmb`, `index.json`, cached listfile) writes to a `.part` sibling first and commits via `os.replace`. Never leave half-written tiles on failure.
- Never downsample Terrain-RGB PNGs directly in RGB space: `importer/src/wowmap_import/dem.py` decodes child quadrants to `float32` yards, averages in height-space (missing ocean quadrants default to `0.0`), and re-encodes so 24-bit fixed-point carries never corrupt.

## WMB2 binary format and building WebP textures

Defined in `importer/src/wowmap_import/buildings.py`:

- **Header** (16 bytes LE, `Struct("<4sIII")`): `magic = b"WMB2"`, `version = 2`, `vertex_count`, `batch_count`.
- **Batch table** (`batch_count * 12` bytes LE, `Struct("<III")`): `texture_fdid` (`0` = untextured color fallback; bit `0x80000000` `WMB_BATCH_FLAG_FOLIAGE` flags foliage M2 batches), `first_vertex`, `vertex_count` (multiple of 3).
- **Vertex payload** (28 bytes/vertex LE): `<f4` `x_norm`, `y_norm`, `z_yards`, `u`, `v`; `i1` quantized unit normal `nx`, `ny`, `nz`, `pad_n`; `u1` diffuse color `r`, `g`, `b`, `pad_c`.
- **Deduplication and simplification**: deduplicate `MODF` and `MDDF` placements across ADTs by `unique_id`; filter M2 props smaller than `MIN_M2_EXTENT_YARDS` (4.5 yd); simplify meshes above `CLUSTERING_MIN_TRIANGLES` (200) via 1.0 yd UV-preserving grid clustering; apply `TERRAIN_EXAGGERATION_COMPENSATION` (0.55) to non-mega-city structures (`< MEGA_WMO_EXTENT_YARDS` 250 yd).
- **WebP textures (`_export_building_texture`, max 512px via `LANCZOS`)**:
  - **Opaque WMO/M2** (`preserve_alpha=False`): convert to `RGB` before saving (`quality=80`). Dropping alpha is mandatory because WoW BLP alpha stores specular/roughness and lossy WebP zeroes RGB where `alpha == 0`. Overwrites existing disk files if they are `RGBA` or smaller than target.
  - **AlphaKey/foliage M2** (`blending_mode >= 1`, `preserve_alpha=True`): convert to `RGBA` and save with `quality=85` and `exact=True` so RGB under transparent pixels stays intact without dark halos. Overwrites existing disk files if they are not `RGBA` or smaller than target.

## Telemetry and redaction rules

Defined in `importer/src/wowmap_import/telemetry.py` (cross-cutting contract: `.claude/references/logging.md`):

- Never call `print()` in pipeline code. Emit logs with `telemetry.log(level, event, **fields)` using constant snake_case event strings and top-level snake_case fields (`ts`, `level`, `event`, `trace_id`, `span_id` are added automatically).
- Wrap every run and phase in `telemetry.step(name, **attributes)` to create nested OpenTelemetry spans and emit `step.start`, `step.end` (`duration_ms`), or `step.error` (`error_type`, `error_message`, `stack`).
- Attach `telemetry.outgoing_headers()` to outgoing HTTP calls (such as listfile downloads) to propagate W3C `traceparent`.
- Register sensitive paths and credentials once at startup via `telemetry.add_redaction(value, replacement)` (`_register_redactions` in `importer/src/wowmap_import/cli.py` redacts `WOW_ROOT`, `TILES_DIR`, `CACHE_DIR`, `DATABASE_URL`, home dir, and importer root). Redaction matches slash/escaped variants on a path boundary so `/wow` never corrupts `/wowread`. Never pass connection strings or tokens as log fields.
