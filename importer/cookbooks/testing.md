# Importer Testing and Synthetic Fixtures

Testing conventions for `importer/tests/`. Cross-cutting test discipline: `.claude/references/test-rules.md`.

## Commands

Run pytest through `uv` from the repo root (`importer/pyproject.toml` sets `testpaths = ["tests"]`, `pythonpath = ["tests"]`, and `addopts = ["-ra", "--strict-markers"]`):

```bash
uv run --project importer pytest importer/tests
uv run --project importer pytest importer/tests/test_buildings.py
uv run --project importer pytest importer/tests -k "alpha"
```

## Targeted test map

| Changed module(s) | Test file(s) to run |
|---|---|
| `importer/src/wowread/adt.py` | `importer/tests/test_adt.py` |
| `importer/src/wowread/archive.py` | `importer/tests/test_archive.py` |
| `importer/src/wowread/blp.py` | `importer/tests/test_blp.py` |
| `importer/src/wowread/blte.py` | `importer/tests/test_blte.py` |
| `importer/src/wowread/buildinfo.py`, `importer/src/wowread/config.py` | `importer/tests/test_buildinfo.py`, `importer/tests/test_config.py` |
| `importer/src/wowread/encoding.py`, `importer/src/wowread/index.py`, `importer/src/wowread/root.py` | `importer/tests/test_encoding.py`, `importer/tests/test_index.py`, `importer/tests/test_root.py` |
| `importer/src/wowread/listfile.py`, `importer/src/wowread/storage.py`, `importer/src/wowread/wdt.py` | `importer/tests/test_listfile.py`, `importer/tests/test_storage.py`, `importer/tests/test_wdt.py` |
| `importer/src/wowread/m2.py`, `importer/src/wowread/wmo.py` | `importer/tests/test_m2.py`, `importer/tests/test_wmo.py` |
| `importer/src/wowmap_import/buildings.py`, `importer/src/wowmap_import/dem.py` | `importer/tests/test_buildings.py`, `importer/tests/test_dem.py` |
| `importer/src/wowmap_import/hd_bake.py`, `importer/src/wowmap_import/liquid.py` | `importer/tests/test_hd_bake.py`, `importer/tests/test_liquid.py` |
| `importer/src/wowmap_import/pyramid.py`, `importer/src/wowmap_import/world.py` | `importer/tests/test_pyramid.py`, `importer/tests/test_world_layout.py` |
| `importer/src/wowmap_import/cli.py`, `importer/src/wowmap_import/telemetry.py` | `importer/tests/test_cli.py`, `importer/tests/test_telemetry.py` |
| `importer/src/wowmap_import/settings.py`, `importer/src/wowmap_import/maps.py` | `importer/tests/test_settings_and_maps.py` |

## Zero game-file dependency and `builders.py`

- Never read `WOW_ROOT`, real CASC archives, Blizzard BLP/ADT/WMO/M2 files, or a downloaded listfile in unit tests. Every test must run offline and deterministically using pytest `tmp_path` and in-memory bytes.
- Assemble synthetic CASC fixtures with `importer/tests/builders.py` (imported directly as `from builders import ...` via `pythonpath = ["tests"]`):
  - BLTE: `n_block`, `z_block`, `raw_block`, `blte_single`, `blte_chunked`
  - Archives and indices: `archive_entry_with_header`, `index_file`, `index_name`
  - Encoding and root: `encoding_file`, `RootBlock`, `root_file`
  - WDT and configs: `wdt_chunk`, `maid_payload`, `build_info`, `build_config`
- Cover both archive layouts (30-byte header and bare BLTE) and negative/boundary `FormatError` cases (truncated headers, wrong magic, out-of-range offsets, unsupported versions).
- Test contracts and observable outputs (decoded bytes, PNG/WebP modes and pixels, `WMB2` binary layout, JSON log lines), never internal helper call counts.

## Avoiding gitleaks false positives on `*_KEY` fixtures

`.gitleaks.toml` runs default rules (including `generic-api-key`) in lefthook and CI.

- Never assign a high-entropy 32-character hex literal to any variable or key name matching `*_KEY` (such as `BUILD_KEY`, `ROOT_KEY`, `API_KEY`).
- Construct synthetic hex keys with low-entropy repeating expressions (e.g. `"abcd" + "ef" * 14`, `"1" * 32`, `bytes([0x10]) * 16`) as in `importer/tests/test_storage.py`, or name constants `*_CKEY` / `*_EKEY` with sequential hex digits as in `importer/tests/test_config.py`.
- Never edit `.gitleaks.toml` or use `--no-verify` to silence a secret scanner finding.

## Pre-existing failures (Healthy Baseline Rule)

When a test fails after an edit, capture `uv run --project importer pytest importer/tests` on a `git stash -u` baseline and on your change, diff both outputs in `.me/`, and STOP and ASK if the failure is pre-existing (`.claude/references/test-rules.md`).
