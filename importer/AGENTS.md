# AGENTS.md - importer

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: Read-only WoW client reader (wowread) and terrain/DEM/building tile builder (wowmap-import)

- **Stack**: Python 3.12 / uv / hatchling / numpy / Pillow / psycopg
- **Entry point**: `importer/src/wowmap_import/cli.py`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Verification

<!-- AGENTIC-SETUP:AUTOGEN:test-mode START -->
Test runner: **pytest**. Discipline rules: `.claude/references/test-rules.md`.

### Commands

| Action | Command |
|---|---|
| All tests | `uv run --project importer pytest importer/tests` |
| Single file | `uv run --project importer pytest importer/tests/test_<module>.py` |
| Pattern match | `uv run --project importer pytest importer/tests -k '<name>'` |

The full suite runs in CI, or before pushing where no CI runs it (root `AGENTS.md` "Verification before push"). Locally, run only the tests relevant to your change.

### Which tests to run when you change what

| If you changed... | Run these tests |
|---|---|
| `src/wowread/<format>.py` | `uv run --project importer pytest importer/tests/test_<format>.py` |
| `src/wowmap_import/buildings.py`, `dem.py`, `hd_bake.py`, `liquid.py` | `test_buildings.py`, `test_dem.py`, `test_hd_bake.py`, `test_liquid.py` |
| `src/wowmap_import/pyramid.py`, `world.py`, `cli.py`, `telemetry.py` | `test_pyramid.py`, `test_world_layout.py`, `test_cli.py`, `test_telemetry.py` |
| `src/wowmap_import/settings.py`, `maps.py` | `test_settings_and_maps.py` |

### Verification before push

1. Run targeted tests
2. `/pl-review-working-tree` on the uncommitted diff (correctness + cookbook compliance)

Test philosophy: `.claude/references/test-rules.md`.

Synthetic fixtures only (`tests/builders.py`): never read local WoW game files in unit tests.

Baseline capture (Healthy Baseline Rule, root `AGENTS.md`): when a test fails after your change, run `uv run --project importer pytest importer/tests` on a `git stash -u` baseline and on your change, and diff both outputs under `.me/<slug>/logs/` (recipe: `.claude/references/test-rules.md` rule 7). If proven pre-existing, STOP and ASK.
<!-- AGENTIC-SETUP:AUTOGEN:test-mode END -->

## Lessons Learned

<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header START -->
Subproject-specific incidents. Format: see `.claude/references/lessons-learned-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header END -->

<!-- Add entries below this line. -->

## Code Path Parity

<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header START -->
Files inside this subproject that must stay in sync. Format: see `.claude/references/code-path-parity-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header END -->

<!-- Add parity rows below this line. -->
