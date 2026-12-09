# AGENTS.md - importer

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: Read-only WoW client reader (wowread) and terrain/DEM/building tile builder (wowmap-import)

- **Stack**: Python 3.12 / uv / hatchling / numpy / Pillow / psycopg
- **Entry point**: `importer/src/wowmap_import/cli.py`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Read before

| Task | Fragment |
|---|---|
| Parsing CASC, BLTE, root, encoding, WDT, ADT, BLP, WMO, or M2 files in `wowread` | `cookbooks/wowread-formats.md` |
| Changing CLI subcommands, terrain/DEM/liquid bakes, `WMB2` buildings, WebP textures, or telemetry | `cookbooks/tile-and-3d-pipeline.md` |
| Writing or running pytest tests, adding synthetic builders, or handling gitleaks `*_KEY` fixtures | `cookbooks/testing.md` |

## Verification

- Run targeted tests or the full suite: `uv run --project importer pytest importer/tests`
- Run `/pl-review-working-tree` on the uncommitted diff before pushing.
- Targeted test mapping, synthetic fixture rules (`importer/tests/builders.py`), and Healthy Baseline capture: `cookbooks/testing.md` and `.claude/references/test-rules.md`.

## File map & pitfalls

- `importer/src/wowread/`: pure read-only binary readers; no logging, no env access, no DB. Always open archives `"rb"` and raise `FormatError` on invalid bytes.
- `importer/src/wowmap_import/`: CLI (`cli.py`), orchestration (`terrain.py`), HD/DEM/liquid/3D bakers (`hd_bake.py`, `tiles.py`, `pyramid.py`, `dem.py`, `liquid.py`, `buildings.py`), DB upsert (`maps_db.py`), telemetry (`telemetry.py`).
- Pitfalls: `.idx` buckets are 2 hex chars; `data.NNN` entries may omit the 30-byte header; `ProcessPoolExecutor` workers must stay module-level and write via `.part` + `os.replace`; Terrain-RGB parent merges must average in `float32` height-space, never RGB space; never use `print()` (use `telemetry.log`/`telemetry.step`).

## Lessons Learned

<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header START -->
Subproject-specific incidents. Format: see `.claude/references/lessons-learned-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header END -->

<!-- Add entries below this line. -->

### Archive reads fail with missing `BLTE` magic on valid CASC entries

- **Symptom**: Real imports skip valid tiles with `FormatError: stream does not start with the BLTE magic`.
- **Root cause**: Some CASC `data.NNN` entries store `BLTE` directly at the index offset without the 30-byte local entry header, and the index `size` equals the BLTE size.
- **What to check**:
  - `importer/src/wowread/archive.py` checks `raw[:4] == b"BLTE"` first, then `raw[30:34] == b"BLTE"`, before raising `FormatError`.
  - `importer/tests/test_storage.py` and `importer/tests/test_archive.py` cover both headered and headerless entries.
- **Reference**: `.me/research/blte-magic-failures/findings.md`

### Opaque building textures darken or lose RGB when exported as RGBA WebP

- **Symptom**: Baked WMO/M2 building textures render black or with dark halos in the 3D view.
- **Root cause**: WoW opaque BLPs store specular/roughness in alpha; lossy RGBA WebP zeroes RGB where `alpha == 0`, while M2 foliage (`blending_mode >= 1`) needs real alpha preserved without dark fringes.
- **What to check**:
  - `_export_building_texture` in `importer/src/wowmap_import/buildings.py` converts opaque textures (`preserve_alpha=False`) to `RGB` and saves `AlphaKey`/foliage textures (`preserve_alpha=True`) as `RGBA` with `exact=True`.
  - Existing `.webp` files on disk are overwritten when their mode (`RGB` vs `RGBA`) or max dimension disagrees with the target.
- **Reference**: commits `ea69295`, `04326e0`

## Code Path Parity

<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header START -->
Files inside this subproject that must stay in sync. Format: see `.claude/references/code-path-parity-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header END -->

<!-- Add parity rows below this line. -->

| Group | Files | What duplicates | Check | What breaks silently |
|---|---|---|---|---|
| Liquid type ID sets | `importer/src/wowread/adt.py`, `importer/src/wowmap_import/liquid.py` | Verified `LiquidType.db2` ID sets for ocean, lake, river, and special liquids (already diverged on `1251`, `1279`) | Compare `_OCEAN/_LAKE/_RIVER/_SPECIAL_LIQUID_TYPES` in `adt.py` against `*_LIQUID_TYPES` in `liquid.py` when adding a liquid ID | Chunk liquid priority or transparency mask disagrees with the world liquid map classification |
| Known map registry | `importer/src/wowmap_import/maps.py`, `importer/src/wowmap_import/world.py` | Supported map IDs (`KNOWN_MAPS`) and their 128x128 world placements (`LAYOUT`) | Every `map_id` in `KNOWN_MAPS` has a matching `Placement` in `LAYOUT` and passes `validate_layout` | CLI accepts `--map-id` or `--all` and fails at runtime with `LayoutError` |
