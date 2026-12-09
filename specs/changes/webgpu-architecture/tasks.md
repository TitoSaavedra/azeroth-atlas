# Tasks: webgpu-architecture

Each task includes its tests (`spec-delta.md`, `engineering-quality` requirement "Tests", T8). A task is done when its checks in `validation.md` pass.
Phase A is detailed. Later phases are coarse and are refined when they start.

## Review

- [ ] Owner approves `proposal.md`, `spec-delta.md` and `design.md`.
- [ ] Owner approves the constitution edits (`mission.md`, `tech-stack.md`, `roadmap.md`).
- [ ] Owner confirms the motion tokens (U18) and the shell budget (L4).

## Phase A: Foundation and first map

### A0. Agentic setup and Windows spikes

- [ ] Rebase `feat/webgpu-renderer` onto `main`. `main` already has `.github/workflows/ci.yml`, `.github/dependabot.yml` and the asset guard; extend them, do not duplicate them.
- [ ] Spikes S1 (Dawn headless WebGPU on Windows), S9 (Chrome WebGPU flags for Playwright) and S10 (Stop-hook loop-guard field). Record each in `validation.md` section SP.
- [ ] Nested `AGENTS.md` in `apps/web`, `packages/engine`, `packages/api-client`, `api`, `crates/wowread`, `crates/bakers` and `crates/cli`. Each lists that package's commands and constraints only.
- [ ] `.gemini/settings.json` with `context.fileName: ["AGENTS.md"]`. No `GEMINI.md`.
- [ ] Delta rules of `design.md` section 20.2 in `scripts/check-specs.mjs`, covered by fixture tests in `scripts/check-specs.test.mjs` (one valid and one invalid delta per rule).
- [ ] `.claude/settings.json`: deny rules (`.me/sessions/**`, WoW install path) and the allowlist (`mise run *`, read-only git, `pnpm *`, `cargo *`). `.claude/settings.local.json` in `.gitignore`.
- [ ] Hook scripts: `scripts/agent-guard.mjs` (PreToolUse, exit 2 on forbidden paths), `scripts/agent-format.mjs` (PostToolUse on Edit and Write), `scripts/agent-stop-check.mjs` (Stop, loop guard per S10).
- [ ] Project skills in `.claude/skills/`: `sdd-change`, `pl-add-engine-layer`, `rust-stage`, `pl-run-perf-bench`, `i18n-key`.
- [ ] Project subagents in `.claude/agents/`: `reviewer`, `test-writer`, `perf-profiler`, `spec-checker`. Each file sets `model` and `effort`.
- [ ] `.mcp.json`: Playwright MCP and Chrome DevTools MCP.
- [ ] `.dependency-cruiser.cjs` with the layer rules of `design.md` section 2; one fixture violation per rule; CI job `boundaries`.
- [ ] `deny.toml` for cargo-deny; crate-graph check script in `scripts/` (reads `cargo metadata`).
- [ ] Coverage thresholds (90%) for pure TypeScript and for `wowread` and `bakers`.
- [ ] Stryker configuration for the pure modules of `packages/engine`; `mise run test:mutation`.
- [ ] `lefthook.yml` (pre-commit: format, lint staged files, fast tests) and commitlint configuration (Conventional Commits).
- [ ] GitHub Actions: `ci.yml` jobs `check`, `test`, `check-specs`, `boundaries`, `build`, `bundle-size`, all with `jdx/mise-action`; `claude-review.yml` with `anthropics/claude-code-action` on every pull request.
- [ ] `mise.toml` tasks: `check:fast`, `check-specs`, `test:mutation`, `bench`, `traces`, `logs:search`.
- [ ] Observability: OpenTelemetry Collector service in `docker-compose.yml`, file exporter writing JSONL to `.me/traces/` (gitignored). `.me/traces/` in `.gitignore`.
- [ ] Tests: `mise run traces` returns the spans of a test request that carries `traceparent`.

### A1. Monorepo and tooling

- [ ] Create `apps/web` (Svelte 5, Vite, TypeScript strict, Tailwind v4, shadcn-svelte).
- [ ] Create `packages/engine` (`@wowmap/engine`) and `packages/api-client` (`@wowmap/api-client`).
- [ ] Add `apps/web`, `packages/*` to `pnpm-workspace.yaml`; keep `api/` at its path.
- [ ] Create the Cargo workspace (`Cargo.toml`, `crates/wowread`, `crates/bakers`, `crates/cli`) with `#![deny(missing_docs)]`.
- [ ] Pin Rust in `mise.toml`.
- [ ] `mise.toml` tasks: `dev`, `build`, `test`, `check`, `bundle-size`, `bench`.
- [ ] ESLint flat config: typescript-eslint, `eslint-plugin-jsdoc`, `eslint-plugin-boundaries` (element types from `design.md` section 2).
- [ ] `clippy.toml` disallowed items for `wowread` and `bakers`; the `cargo metadata` allow-list check.
- [ ] Tests: the lint configuration itself has a fixture test (one valid and one violating file per rule).

### A2. Pure modules

- [ ] `tiles/`: world grid conversions, tile ids, quadtree selection.
- [ ] `camera/`: float64 state, RTC, tilt projection, limits, input intents.
- [ ] `clock/`: engine clock (pause, scale, reduced motion), easing functions.
- [ ] `budget/`: upload byte budget, CPU budget, priority queue.
- [ ] `resources/vram-lru.ts`: LRU per class.
- [ ] `formats/`: decoders for `WTI1`, `WMSH`, `WMB2` v2 and v3 (after A6), KTX2 headers, Terrain-RGB, `index.json`.
- [ ] `stats/`: window aggregation and percentiles.
- [ ] Tests: unit tests for each module; coverage at least 90% lines for the pure set.

### A3. Engine skeleton

- [ ] `device/`: `requestGpuDevice`, feature negotiation, capability report, device-lost handling.
- [ ] `core/` interfaces and `compose.ts`.
- [ ] `clock/frame-loop.ts`: on-demand scheduling (`map-renderer` A3 and A4).
- [ ] `resources/registry.ts`, `texture-pool.ts`, `buffer-pool.ts`.
- [ ] `log/logger.ts`: JSON lines with trace context; redaction.
- [ ] Tests: fake-device contract tests for the pool and the frame loop; a headless WebGPU test for device-lost recovery (T3).

### A4. Workers

- [ ] `workers/pool.ts`: size rule W1, stale marking, transfers.
- [ ] `decode.worker.ts`: `ktx2` (Basis transcoder WASM, vendored with its licence file), `webp`, `png-terrain`, `json`.
- [ ] Tests: unit tests on the message protocol with a fake worker; a golden decode test on a synthetic KTX2 file.

### A5. Imagery and terrain for one continent

- [ ] Imagery quadtree over the KTX2 pyramid (Eastern Kingdoms first).
- [ ] DEM terrain: shared grid per LOD, vertex-shader heightfield, skirts, frustum culling.
- [ ] Camera: planar 2D and tilted, continent fly-to, WASD, limits, reversed-Z.
- [ ] Tests: contract tests for the imagery and terrain layers; headless WebGPU test for pass ordering; Playwright visual baseline for one view.

### A6. Importer groundwork

- [ ] `crates/wowread`: BLTE, archive and index readers, ADT root headers, `Read + Seek` inputs.
- [ ] `crates/bakers`: KTX2 encoder for imagery (Basis UASTC + Zstd), Terrain-RGB encoder.
- [ ] `crates/cli`: `wowmap-import terrain` for one map only (parity target for the Python `terrain` stage).
- [ ] Tests: golden tests for each parser and encoder on synthetic fixtures; a read-only test on the install path (I3).
- [ ] Real-data parity of `terrain` for one map, run locally; summary to `validation.md` section D.

### A7. UI shell

- [ ] Svelte 5 shell, CSS splash in the HTML.
- [ ] Motion and design tokens in the Tailwind v4 theme; dark default.
- [ ] shadcn-svelte components copied into `apps/web/src/lib/components/ui`.
- [ ] i18n `es` and `en` with a key parity test.
- [ ] Unsupported-browser screen; "run `mise run import`" message.
- [ ] Options panel (lazy).
- [ ] `EngineBridge` with typed commands and events.
- [ ] Tests: component tests for the shell states; i18n parity test; Playwright tests for the unsupported and no-data messages.

### A8. Fast load and bundle budget

- [ ] Engine as a lazy chunk; `requestGpuDevice` before canvas mount (L1, L2).
- [ ] Lazy panels (L3).
- [ ] Self-hosted fonts, subset to es and en, `font-display: swap` (L6).
- [ ] `scripts/bundle-size.mjs` and the `bundle-size` task (L7, Q5).
- [ ] Tests: the bundle check fails on a synthetic oversized chunk; Playwright network test for L6.

### A9. Serving and development

- [ ] Vite dev server on the host with COOP and COEP headers (V4).
- [ ] Caddy in Docker serving `apps/web/dist`, `/tiles/*` and `/api/*` on `127.0.0.1:3100` (V1 to V3).
- [ ] `docker-compose.yml`: `web` service; `docs/urls.md` and `README.md` updated.
- [ ] Tests: header test (V3) and origin test (V5) against the running Caddy.

### A10. Spikes and bench

- [ ] Spikes S1 to S8 (`proposal.md` section 4); each result recorded in `validation.md` section SP.
- [ ] `mise run bench`: Elwynn scenario (`validation.md` section P), baseline on the reference machine.
- [ ] Tests: the bench runs in CI-less mode and reports JSON; regression comparison has a unit test.

## Phase B: Buildings and water

- [ ] Importer: `WMB2` v3 writer with meshoptimizer streams; KTX2 building textures; coast field; `bakers` ports for buildings and liquids (golden and parity tests).
- [ ] Engine: buildings layer (LOD tiers, texture array pool, per-vertex fallback) with contract and headless tests.
- [ ] Engine: hillshade on the GPU; continent silhouettes below zoom 5.5.
- [ ] Engine: water layer (categories, flow, coast field, The Maelstrom, animation A4, A5).
- [ ] UI: Buildings and Water toggles; visual regression for each.

## Phase C: Foliage and shadows

- [ ] Spike S2 decided (draw granularity) and recorded in `validation.md` section SP.
- [ ] Importer: `foliage` stages in Rust (census, validation, `WTI1`, `WMSH`, `foliage-repack`); wgpu impostor bake (S8).
- [ ] Engine: resident `WTI1` buffers, compute culling, indirect draws, impostor and near-mesh pipelines, fades, wind (A7).
- [ ] Engine: contact shadows.
- [ ] VRAM budget tuned on the Elwynn scenario; result in `validation.md` section P.
- [ ] Tests: headless compute test for culling; golden tests for every foliage baker.

## Phase D: Overlays, labels and tools

- [ ] Picking through the id buffer (K1, K2).
- [ ] MSDF labels and icon atlas (Y7, Y8); build step for the atlas.
- [ ] Grid overlay, routes, zones, points, transports (A8).
- [ ] Annotation tools, drawer and snapshot (U10).
- [ ] `map-search`: migration, endpoint, client, cache (S1 to S6).
- [ ] Mob card and layer filters (es and en).
- [ ] Terrain view for every continent in one world space; animated fly-to between continents (D17).
- [ ] Tests: visual regression for every surface; API tests for search; contract tests for each new layer.

## Importer track (alongside Phases A to D)

- [ ] Benchmark each Python stage; record in `validation.md` section SP.
- [ ] Port `npcs`, `dem`, `liquids`, `buildings`, `foliage`, `foliage-repack` in the order of the benchmark, one stage per change.
- [ ] Per stage: golden tests, real-data parity, then removal of the Python stage.
- [ ] Remove the Python importer when no stage remains.

## Completion

- [ ] Merge `spec-delta.md` into `specs/capabilities/` (`engineering-quality`, `map-renderer`, `map-ui`, `map-search`, `client-import`, `import-observability`).
- [ ] Update `AGENTS.md` project rules that refer to the renderer.
- [ ] Delete `specs/changes/webgpu-architecture/`.
