# AGENTS.md

This project uses **Spec-Driven Development (SDD)**. The specs in `specs/` are the source of truth. Read them before
changing anything, and keep them in sync with the code.

## Source of truth
- `specs/constitution/` holds `mission.md`, `tech-stack.md` and `roadmap.md`.
- `specs/capabilities/<capability>/spec.md` is the living description of what the system does now.
- `specs/changes/<name>/` holds a change while it is in flight: `proposal.md`, `design.md`, `spec-delta.md`,
  `tasks.md`, `validation.md`.
- `specs/formats/<name>.md` is the schema of each versioned file format (added with the first change that uses it).
- The superseded MapLibre/WebGL2 viewer is kept only at git tag `archive/webgl-renderer`.

## Workflow
1. **Propose.** Create `specs/changes/<name>/` on a branch. Write the proposal, design, spec-delta, tasks and validation.
2. **Implement.** Small task groups. Each task ships its tests (see the change's `spec-delta.md`, `engineering-quality`).
3. **Validate.** The owner checks the work against `validation.md`.
4. **Merge.** Merge the spec-delta into `specs/capabilities/<capability>/spec.md`, check off the roadmap item (remove it
   from `roadmap.md`), and delete `specs/changes/<name>/`. Git history is the record; no archive folder is kept.
5. **Replan.** Revisit the roadmap and the constitution when the plan changes.

## Writing style for specs
- Decisions and hard constraints only: MUST, MUST NOT, numbers, interfaces, tables.
- No history, no dates of past events, no rationale paragraphs (one short "why" per decision at most).
- Living capability specs describe current behaviour only.

## Rules for agents
- Read `specs/` before changing anything. Treat `specs/capabilities/` as current truth.
- Keep specs and code in sync within the same change.
- Work in small, reviewable steps.
- Ask the owner for product and architecture decisions. Record open items as spikes or open questions in the change; do not invent them.
- Before working on the map, read open review annotations with `mise run annotations`. Reply to them
  (`POST /api/annotations/:id/replies`) and resolve the ones you fix (`PATCH /api/annotations/:id/status`).

## Agentic setup
- `CLAUDE.md` imports this file. `.gemini/settings.json` makes Gemini read it too. No other copy exists.
- Nested `AGENTS.md` files in `apps/web`, `packages/engine`, `packages/api-client`, `api` and `crates` hold that
  package's commands and hard constraints. They link to the specs by path and never copy spec text.
- Claude Code: `.claude/settings.json` (committed) holds the permission rules and the hooks in `.claude/hooks/`
  (path guard, formatter on edit, and the `check:fast` stop check). Project skills are in `.claude/skills/` and
  subagents in `.claude/agents/`. `.claude/settings.local.json` stays local and is never committed.
- Module boundaries are enforced twice: `eslint.config.js` (editor and `mise run lint`) and `.dependency-cruiser.cjs`
  (`mise run boundaries`). The Rust crate graph is checked by `scripts/check-crate-graph.mjs`; `deny.toml` configures
  cargo-deny.
- Commits go through lefthook (format, lint, specs) and commitlint (Conventional Commits). Hooks are never skipped.
- Run every command through mise: `mise run check` before a pull request, `mise run test` for the suites.
- Look up library APIs with Context7 before writing code that uses them.

## Project rules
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
