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
This package has no test files yet (`mise run test` finds nothing to run for it); agents must compensate with the checks below.

Before declaring a change complete:

- **Lint**: `mise run lint`
- **Type check**: `mise run typecheck`
- **Read the full modified file**, not just the diff.
- **Manual smoke**: the client has no server of its own; run `mise run dev`, trigger a search in the UI (it goes through `search()`), then stop the dev server. Describe the manual scenario in the PR description.
- **Review the diff**: run `/pl-review-working-tree` before pushing - it reviews the uncommitted diff for correctness AND for violations of this AGENTS.md cookbook.

The **Healthy Baseline Rule** (root `AGENTS.md`) applies to lint / build / type-check too: a failure after your changes is yours unless evidence proves it pre-existing. If proven pre-existing, STOP and ASK - do not silently fix.

When a test suite is added, re-run the scaffold to replace this section.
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
