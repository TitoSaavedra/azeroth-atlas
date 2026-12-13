# AGENTS.md (packages/api-client)

`@wowmap/api-client`: typed client for the `/api` routes and their DTO types. The root `AGENTS.md` rules apply here too.

Docs: `docs/webgpu-architecture.md` (sections 2 and 16), `docs/tech-stack.md`.

## Commands (run from the repository root)
- `mise run typecheck`, `mise run lint`, `mise run boundaries`: static checks.
- `mise run test`: vitest.

## Layout
- `src/index.ts`: the only public entry. Everything else is internal.

## Hard constraints
- Imports DTO types only. Never imports `apps/web`, `@wowmap/engine` or `api/`.
- `apps/web` imports `src/index.ts` only.
- Every function, class and method has TSDoc with parameters, return value and errors.
- A DTO change changes the matching API route and its tests in the same change.
- `search(query, lang, limit)` takes `lang` as `es` or `en` and returns typed results.
- Requests to `/api/` carry a `traceparent` header. No secrets or personal data in logs.

## Overview

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: `@wowmap/api-client`, the typed client of the `/api` routes and their DTO types.

- **Stack**: TypeScript library
- **Entry point**: `packages/api-client/src/index.ts`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Command table

<!-- AGENTIC-SETUP:AUTOGEN:commands START -->
| Action | Command |
|---|---|
| Lint | `mise run lint` |
<!-- AGENTIC-SETUP:AUTOGEN:commands END -->

## Verification

<!-- AGENTIC-SETUP:AUTOGEN:test-mode START -->
Test runner: **Vitest**. Discipline rules: `.claude/references/test-rules.md`.

### Commands

| Action | Command |
|---|---|
| All tests | `pnpm -C packages/api-client exec vitest run` |
| Single file | `pnpm -C packages/api-client exec vitest run test/<name>.test.ts` |
| Pattern match | `pnpm -C packages/api-client exec vitest run -t '<name>'` |
| Type check | `mise run typecheck` |

Tests pass a fake `fetch` through `ApiClientOptions.fetch`. The route fixtures are read from
`api/test/fixtures/route/` with `node:fs`, by a path built from `import.meta.url`; the package never imports `api/`.

### Which tests to run when you change what

| If you changed... | Run these tests |
|---|---|
| `src/index.ts` or `src/errors.ts` | `test/route.test.ts`, `test/profiles.test.ts` |
| `src/dto.ts` route types | `test/route.test.ts` |

### Verification before push

1. Run the targeted tests above
2. `mise run lint`
3. `mise run typecheck`
4. `/pl-review-working-tree` on the uncommitted diff (correctness + cookbook compliance)

Test philosophy: `.claude/references/test-rules.md`.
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
