# AGENTS.md

Read `docs/` before changing architecture or public interfaces, and keep documentation in sync with the code.

## Documentation & tracking
- `docs/tech-stack.md`: goals, hard constraints, live and target stack.
- `docs/webgpu-architecture.md`: WebGPU engine, asset formats, Rust importer crate layout.
- `docs/perf-validation.md`: performance targets and GPU baselines.
- `docs/travel-routing.md`: 3D navmesh and multi-modal travel routing design.
- `docs/urls.md`: local URLs, ports, TLS setup.
- Planned work is tracked in GitHub milestones and issues.
- Archived snapshots: earlier MapLibre/WebGL2 frontend at git tag `archive/webgl-renderer`; superseded SDD specs at git tag `archive/sdd-specs`.

## Rules for agents
- Work in small, reviewable steps.
- Ask the owner for product and architecture decisions instead of inventing them.
- Before working on the map, read open review annotations with `mise run annotations`. Reply to them
  (`POST /api/annotations/:id/replies`) and resolve the ones you fix (`PATCH /api/annotations/:id/status`).

## Agentic setup
- `CLAUDE.md` imports this file. `.gemini/settings.json` makes Gemini read it too. No other copy exists.
- Nested `AGENTS.md` files in `apps/web`, `packages/engine`, `packages/api-client`, `api` and `crates` hold that
  package's commands and hard constraints. They link to `docs/` by path and never copy doc text.
- Claude Code: `.claude/settings.json` (committed) holds the permission rules and the hooks in `.claude/hooks/`
  (path guard, formatter on edit, and the `check:fast` stop check). Project skills are in `.claude/skills/` and
  subagents in `.claude/agents/`. `.claude/settings.local.json` stays local and is never committed.
- Module boundaries are enforced twice: `eslint.config.js` (editor and `mise run lint`) and `.dependency-cruiser.cjs`
  (`mise run boundaries`). The Rust crate graph is checked by `scripts/check-crate-graph.mjs`; `deny.toml` configures
  cargo-deny.
- Commits go through lefthook (format, lint) and commitlint (Conventional Commits). Hooks are never skipped.
- Run every command through mise: `mise run check` before a pull request, `mise run test` for the suites.
- Look up library APIs with Context7 before writing code that uses them.
- Pass local Docker env overrides via `.me/<task>/docker.env` (never edit `.env`). Rebuild `web` with current `GIT_COMMIT` and `GIT_BRANCH` before live checks.
- Run formatting and lint (`prettier`, `eslint`) only on modified files; baseline untouched files stay as-is on Windows.
- Run a live Chromium/Playwright WebGPU verification pass against real local tiles/routes in addition to `mise run bench` (synthetic tiles) before merging renderer or routing PRs. Keep at most one browser session active per run.
- Close completed GitHub issues with `ul-attach-evidence`: post an acceptance-criteria proof table, measured gates, and PR/commit links on the issue before closing. Because this repository is public and Blizzard/addon content stays local, post text and numeric proof only on GitHub and keep game-derived screenshots local under `.me/<task>/`.

## Project rules
- **WebGPU layer resource discipline:** New engine layers must bound slot residency to pool capacity, protect active `uploading` slots in `VramLru`, cancel off-screen `UploadQueue` jobs with `ImageBitmap` cleanup, schedule secondary layers/overlays below `imagery`/`dem` via `PRIORITY_BAND_*`, align 2.5D `heightRangeYards` and error thresholds with terrain (`0.55 * tiltFactorFromPitch`), and keep idle GPU submits at `0`.
- **Never read, search or edit `.me/sessions/`** (exported session transcripts). They are a backup for the owner,
  not context for agents.
- **Every function, method and class is documented.** TSDoc in TypeScript, doc comments in Rust, Google-style docstrings
  in Python. Each doc covers what it does, each parameter, the return value and the errors raised. When a signature
  changes, its doc and every caller change in the same change. The target gates (ESLint with `eslint-plugin-jsdoc`,
  `#![deny(missing_docs)]`, ruff and pydoclint for Python) enforce this in `mise run check` once they are added.
- **No PO before/after reports** in this repo. The owner declined that flow on 2026-11-28, so don't ask again and
  don't write anything under `X:\Reports` for wow-map.
- The WoW install (`G:\BattleNet\World of Warcraft\_forever_`) is a **read-only** data source, mounted read-only
  into the importer. Never write to it, and never build features that export data back into the game.
- Imported Blizzard and addon data (tiles, models, the QuestieDB, GatherMate2 and FlowUp content) stays local. Don't
  commit it, and don't publish it.
- Don't copy or use FlowUp's walk grid or route files (All Rights Reserved).
- **Research lives in `.me/research/<topic>/`** (scripts in `scripts/`, results in `findings.md`), versioned in git so
  nothing is lost. Downloaded files and game-derived content never go there: they stay in a temp folder.
- Research and reference notes: `X:\Github\Personal\wow-forever-kb\docs` (`01`, `05` and `23` especially).

> Portability: this file follows the open AGENTS.md convention so any compliant coding agent can
> adopt the workflow. For Claude Code, the root `CLAUDE.md` imports this file via a single line,
> `@AGENTS.md`, because Claude Code doesn't auto-load AGENTS.md. Keep AGENTS.md canonical and let
> other agent-specific files point here rather than duplicating content.
