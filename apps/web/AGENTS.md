# AGENTS.md (apps/web)

Svelte 5 SPA on Vite, with shadcn-svelte and Tailwind CSS v4. UI only: the renderer and the API client are reached
through their package entry points. The root `AGENTS.md` rules apply here too.

Docs: `docs/webgpu-architecture.md` (sections 15 and 17), `docs/tech-stack.md`.

## Commands (run from the repository root)

- `mise run dev`: Vite dev server on the host, with COOP and COEP headers.
- `mise run build`: production build into `apps/web/dist`.
- `mise run typecheck`, `mise run lint`, `mise run format:check`: static checks.
- `mise run test`: unit and component tests, including the i18n parity test.
- `mise run bundle-size`: shell budget (150 KB gzip) and route chunk budget (30 KB gzip).
- `mise run bench`: Elwynn scenario, GPU machine only.

## Hard constraints

- Import `@wowmap/engine` and `@wowmap/api-client` through their entry points (`index.ts`) only.
- `EngineBridge` is the only module that imports `@wowmap/engine`. Keep `entriesAware: true` on the separate lazy `engine` chunk so the shell stays `<= 150 KB` gzipped (`mise run bundle-size`).
- Components never mutate engine objects; engine state arrives as typed events.
- Never read `canvas.clientWidth` or `canvas.clientHeight` inside the render loop; observe resize via `ResizeObserver` with DPR capped at `<= 2`.
- Throttle and quantize high-frequency engine events (`camera-changed` at ~15 Hz with a trailing flush on settle) and store pose and stats in `$state.raw` so Svelte does not invalidate the DOM at 60-144 Hz.
- Measure FPS from RAF-to-RAF presentation intervals (with an idle-resume baseline reset), never from CPU-only `frameMs`.
- Never import from `api/` or `db/`.
- Use Svelte 5 runes for UI state. No SvelteKit, no SSR.
- Every UI string is an i18n key with `es` and `en` in the same change (skill `i18n-key`).
- Spanish is neutral and has no voseo.
- Every function, class and method has TSDoc.
- Telemetry: OpenTelemetry in the UI; `traceparent` only on `/api/` requests; no secrets in logs.

## Overview

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: Svelte 5 UI of the map: the shell around the WebGPU engine, search and annotations.

- **Stack**: Svelte 5 / Vite (TypeScript, Tailwind CSS v4, shadcn-svelte)
- **Entry point**: `apps/web/src/main.ts`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Command table

<!-- AGENTIC-SETUP:AUTOGEN:commands START -->
| Action | Command |
|---|---|
| Develop | `mise run dev` |
| Lint | `mise run lint` |
| Build | `pnpm -C apps/web run build` |
<!-- AGENTIC-SETUP:AUTOGEN:commands END -->

## Verification

<!-- AGENTIC-SETUP:AUTOGEN:test-mode START -->
Test runner: **Vitest**. Discipline rules: `.claude/references/test-rules.md`.

### Commands

| Action | Command |
|---|---|
| All tests | `pnpm -C apps/web exec vitest run` |
| Single file | `pnpm -C apps/web exec vitest run src/lib/<name>.test.ts` |
| Pattern match | `pnpm -C apps/web exec vitest run -t '<name>'` |
| Type check | `mise run typecheck` |

The full suite runs in CI, or before pushing where no CI runs it (root `AGENTS.md` "Verification before push"). Locally, run only the tests relevant to your change.

### Which tests to run when you change what

| If you changed... | Run these tests |
|---|---|
| `apps/web/src/lib/<x>.ts` | `apps/web/src/lib/<x>.test.ts`, when it exists |
| `apps/web/src/lib/i18n/*` | `apps/web/src/lib/i18n/*.test.ts` (the i18n parity test) |

### Verification before push

1. Run the targeted tests above
2. `mise run lint`
3. `pnpm -C apps/web run build`
4. `/pl-review-working-tree` on the uncommitted diff (correctness + cookbook compliance)

Test philosophy: `.claude/references/test-rules.md`.

Baseline capture (Healthy Baseline Rule, root `AGENTS.md`): when a test fails after your change, run `pnpm -C apps/web exec vitest run` on a `git stash -u` baseline and on your change, and diff both outputs under `.me/<slug>/logs/` (recipe: `.claude/references/test-rules.md` rule 7). If proven pre-existing, STOP and ASK.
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
