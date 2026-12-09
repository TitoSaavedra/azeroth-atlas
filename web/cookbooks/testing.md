# Testing in web

Rules and patterns for Vitest unit tests under `test/`. Cross-cutting test discipline lives in `.claude/references/test-rules.md`.

## Commands

| Action | Command |
|---|---|
| All tests | `pnpm --filter web test` |
| Single file | `pnpm --filter web test test/<file>.test.ts` |
| Pattern match | `pnpm --filter web test -t '<name>'` |
| Type & Svelte check | `pnpm --filter web check` |
| Production build | `pnpm --filter web build` |

## Which tests to run when you change what

| Changed files | Run these tests |
|---|---|
| `src/map/annotation-*.ts` | `test/annotation-context.test.ts`, `test/annotation-geometry.test.ts`, `test/annotation-overlay.test.ts` |
| `src/map/buildings-*.ts` | `test/buildings-format.test.ts`, `test/buildings-layer.test.ts` |
| `src/map/coast-distance.ts`, `src/map/grid-math.ts` | `test/coast-distance.test.ts`, `test/grid-math.test.ts` |
| `src/map/water-*.ts`, `src/map/world-*.ts` | `test/water-terrain.test.ts`, `test/water-timing.test.ts`, `test/maelstrom.test.ts`, `test/world-geometry.test.ts`, `test/world-view.test.ts` |
| `src/map/wasd-controls.ts`, `src/components/fps.ts` | `test/wasd-controls.test.ts`, `test/fps.test.ts` |
| `src/state/map-style.ts`, `src/i18n/*.json` | `test/map-style.test.ts`, `test/i18n.test.ts` |

## Pure-module testing

- Keep domain logic (CRS math, grid resolution, binary WMB2 parsing, water timing, WASD pan math, FPS thresholds, annotation geometry and hit-testing) in pure TypeScript modules with zero MapLibre or DOM imports.
- Test contracts, boundary inputs (`0`, negative, `NaN`, `Infinity`, out-of-bounds), and round-trip invariants directly in Node without launching a browser.

## Boundary mocks only

- Mock only external boundaries; never spy on internal helpers or private state.
- **Storage**: stub `localStorage` with `vi.stubGlobal("localStorage", ...)` and restore with `vi.unstubAllGlobals()` in `afterEach`, including a throwing-storage case for private windows (`test/map-style.test.ts`).
- **WebGL2 and fetch**: build a minimal fake `WebGL2RenderingContext` tracking buffer/VAO/draw counts and stub `fetch` to verify GPU resource creation, preloading progress, and `remove()` cleanup (`test/buildings-layer.test.ts`).
- **Projection**: inject an identity projection `(lngLat) => ({ x: lngLat[0], y: lngLat[1] })` when testing overlay hit-testing (`test/annotation-overlay.test.ts`).
- **Clock**: pass a deterministic `now` callback instead of real timers or sleeps (`src/map/water-layer.ts`, `src/map/water-timing.ts`).

## Synthetic fixtures and i18n completeness

- Construct all fixtures in memory (`buildWmbBuffer` in `test/buildings-format.test.ts`, `makeAnnotation` in `test/annotation-overlay.test.ts`). Never read local game files or write into production directories.
- `test/i18n.test.ts` guards `src/i18n/es.json` and `src/i18n/en.json` for identical key sets, non-empty strings, and identical `{name}` placeholders. Run it after any UI copy change.

## Healthy baseline and verification

- Before pushing, run targeted tests (or `pnpm --filter web test`), `pnpm --filter web check`, `pnpm --filter web build`, and `/pl-review-working-tree`.
- If a test fails after your change, capture a baseline on `git stash -u` vs your change under `.me/<slug>/logs/` (root `AGENTS.md` Healthy Baseline Rule). If proven pre-existing, stop and ask.
