# AGENTS.md

This project uses **Spec-Driven Development (SDD)**. The specs in `specs/` are the source of
truth — read them before changing anything, and keep them in sync with the code.

## Source of truth
- `specs/constitution/` — the spine: `mission.md`, `tech-stack.md`, `roadmap.md`
- `specs/capabilities/<capability>/spec.md` — LIVING description of what the system does now
- `specs/changes/<name>/` — in-flight proposals (proposal, spec-delta, tasks, validation)
- `specs/changes/archive/` — applied changes, filed by date

## Workflow (per roadmap item)
1. **Propose** — on a branch, create a change under `specs/changes/<name>/`: proposal, spec-delta,
   tasks, and a validation scorecard.
2. **Implement** — build it in small task groups with frequent commits.
3. **Validate** — the human reviews against the scorecard (does it work, does it match the spec).
4. **Archive** — merge the spec-delta into `specs/capabilities/`, move the change to
   `specs/changes/archive/YYYY-MM-DD-<name>/`, and check off the roadmap item.
5. **Replan** — revisit the roadmap and constitution; update them as you learn.

## Rules for agents
- Read `specs/` before changing anything; treat `specs/capabilities/` as current truth.
- Keep specs and code in sync: when a decision changes, update the spec in the same change so the
  docs never drift from reality.
- Work in small, reviewable steps; don't dump large unreviewable diffs.
- Ask the human for key product and architecture decisions; capture omissions in the spec rather
  than silently inventing them.
- Before working on the map, read open review annotations (`mise run annotations`) and reply
  (`POST /api/annotations/:id/replies`) or resolve (`PATCH /api/annotations/:id/status`) the ones
  you fix.

## Project rules
- **Never read, search or edit `.me/sessions/`** (exported session transcripts). They are a backup for the owner,
  not context for agents.
- **Every function, method and class is documented**: TSDoc in TypeScript, Google-style docstrings in Python. Each
  doc covers what it does, every parameter, the return value and the errors it raises. When a signature changes, its
  doc and **every caller** are updated in the same change. Linters (`eslint-plugin-jsdoc`, ruff `D` rules +
  `pydoclint`) and strict type checkers (`tsc`, `pyright`) enforce this in `mise run check`, so a parameter added or
  removed without updating its docs or callers fails the check. `mise run docs` generates the API reference (TypeDoc
  and pdoc) into `docs/api/`.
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
