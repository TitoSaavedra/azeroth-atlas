# AGENTS.md - api

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: Hono HTTP API for maps, health, review annotations, and SQL migrations

- **Stack**: Node 26 / Hono / TypeScript / PostgreSQL (pg) / pino
- **Entry point**: `api/src/main.ts`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Commands

<!-- AGENTIC-SETUP:AUTOGEN:commands START -->
| Action | Command |
|---|---|
| Build | `pnpm --filter api build` |
| Type check | `pnpm --filter api typecheck` |
<!-- AGENTIC-SETUP:AUTOGEN:commands END -->

## Verification

<!-- AGENTIC-SETUP:AUTOGEN:test-mode START -->
Test runner: **Vitest**. Discipline rules: `.claude/references/test-rules.md`.

### Commands

| Action | Command |
|---|---|
| All tests | `pnpm --filter api test` |
| Single file | `pnpm --filter api test test/<file>.test.ts` |
| Pattern match | `pnpm --filter api test -t '<name>'` |
| Type check | `pnpm --filter api typecheck` |

The full suite runs in CI, or before pushing where no CI runs it (root `AGENTS.md` "Verification before push"). Locally, run only the tests relevant to your change.

### Which tests to run when you change what

| If you changed... | Run these tests |
|---|---|
| `src/http/routes/annotations.route.ts` | `test/annotations.route.test.ts` |
| `src/services/annotations.service.ts` | `test/annotations.service.test.ts` |
| `src/services/health.service.ts` | `test/health.service.test.ts` |
| `src/services/maps.service.ts` | `test/maps.service.test.ts` |
| `src/db/migrate.ts` | `test/migrate.test.ts` |

### Verification before push

1. Run the targeted tests above
2. `pnpm --filter api typecheck`
3. `pnpm --filter api build`
4. `/pl-review-working-tree` on the uncommitted diff (correctness + cookbook compliance)

Test philosophy: `.claude/references/test-rules.md`.

Baseline capture (Healthy Baseline Rule, root `AGENTS.md`): when a test fails after your change, run `pnpm --filter api test` on a `git stash -u` baseline and on your change, and diff both outputs under `.me/<slug>/logs/` (recipe: `.claude/references/test-rules.md` rule 7). If proven pre-existing, STOP and ASK.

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
