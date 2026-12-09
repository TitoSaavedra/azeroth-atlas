# AGENTS.md - web

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: Bilingual (es/en) MapLibre GL JS + Svelte 5 map viewer and annotation UI

- **Stack**: Vite 8 / Svelte 5 / TypeScript / MapLibre GL JS
- **Entry point**: `web/src/main.ts`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Commands

<!-- AGENTIC-SETUP:AUTOGEN:commands START -->
| Action | Command |
|---|---|
| Develop | `pnpm --filter web dev` |
| Build | `pnpm --filter web build` |
| Type check | `pnpm --filter web check` |
<!-- AGENTIC-SETUP:AUTOGEN:commands END -->

## Verification

<!-- AGENTIC-SETUP:AUTOGEN:test-mode START -->
Test runner: **Vitest**. Discipline rules: `.claude/references/test-rules.md`.

### Commands

| Action | Command |
|---|---|
| All tests | `pnpm --filter web test` |
| Single file | `pnpm --filter web test test/<file>.test.ts` |
| Pattern match | `pnpm --filter web test -t '<name>'` |
| Type check | `pnpm --filter web check` |

The full suite runs in CI, or before pushing where no CI runs it (root `AGENTS.md` "Verification before push"). Locally, run only the tests relevant to your change.

### Which tests to run when you change what

| If you changed... | Run these tests |
|---|---|
| `src/map/annotation-*.ts` | `test/annotation-context.test.ts`, `test/annotation-geometry.test.ts`, `test/annotation-overlay.test.ts` |
| `src/map/buildings-*.ts` | `test/buildings-format.test.ts`, `test/buildings-layer.test.ts` |
| `src/map/coast-distance.ts`, `src/map/grid-math.ts` | `test/coast-distance.test.ts`, `test/grid-math.test.ts` |
| `src/map/water-*.ts`, `src/map/world-*.ts` | `test/water-terrain.test.ts`, `test/water-timing.test.ts`, `test/maelstrom.test.ts`, `test/world-geometry.test.ts`, `test/world-view.test.ts` |
| `src/map/wasd-controls.ts`, `src/components/fps.ts` | `test/wasd-controls.test.ts`, `test/fps.test.ts` |
| `src/state/map-style.ts`, `src/i18n/*.json` | `test/map-style.test.ts`, `test/i18n.test.ts` |

### Verification before push

1. Run the targeted tests above
2. `pnpm --filter web check`
3. `pnpm --filter web build`
4. `/pl-review-working-tree` on the uncommitted diff (correctness + cookbook compliance)

Test philosophy: `.claude/references/test-rules.md`.

Baseline capture (Healthy Baseline Rule, root `AGENTS.md`): when a test fails after your change, run `pnpm --filter web test` on a `git stash -u` baseline and on your change, and diff both outputs under `.me/<slug>/logs/` (recipe: `.claude/references/test-rules.md` rule 7). If proven pre-existing, STOP and ASK.

### Test fixtures

`test/` uses synthetic in-memory fixtures; do NOT pollute production directories with test data.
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
