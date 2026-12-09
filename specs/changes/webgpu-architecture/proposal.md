# Change: webgpu-architecture

Status: proposed, pending owner approval. Detailed design: `design.md`. Requirements: `spec-delta.md`. Checks: `validation.md`. Phased tasks: `tasks.md`.

## 1. Principles

### 1.1 Decoupling
- Every engine subsystem is an interface (`core/`), created only by the composition root `createEngine`. Dependencies are passed in. No singletons, no globals, no service locator.
- A layer depends only on `Layer`, `RenderContext`, `Scheduler` and `Clock`. A layer never imports another layer or the device adapter.
- Pure logic (math, LOD, culling decisions, budgets, parsers, decoders) imports no WebGPU, DOM, `navigator`, `performance` or `self`. It is testable in Node.
- GPU code lives only in adapter modules. Adapters translate pure decisions into descriptors and commands.
- `apps/web` imports `@wowmap/engine` and `@wowmap/api-client` through their entry points only. The engine imports neither UI code nor the API client.
- Rust: `wowread` holds pure parsers (input is bytes or `Read + Seek`); `bakers` holds pure transforms; `cli` holds all I/O, threads, logging and the wgpu adapter. Pure crates may not use `std::fs`, `std::net`, `std::env`, `std::process` or `std::thread`.
- Boundaries are enforced by tools in `mise run check` (section 1.3), not by convention.

### 1.2 Tests in every change
A task is done only when its change includes:
1. unit tests for every pure module it adds or changes;
2. contract tests for every `Layer`, run against a fake device;
3. headless WebGPU tests for every new shader or pipeline (Dawn-based `webgpu` package), or a logged skip with the reason;
4. golden-file tests for every Rust parser and baker, with synthetic committed fixtures; game data is never committed;
5. Playwright visual regression for every new visible surface, and the bench (`mise run bench`) when the frame path changes.

Coverage: at least 90% line coverage for pure TypeScript modules and for the Rust crates `wowread` and `bakers`. Enforced by `mise run test`.

### 1.3 Enforcement

| Rule | Tool | Command |
|---|---|---|
| Layer, UI and engine import boundaries | ESLint flat config with `eslint-plugin-boundaries` | `mise run check` |
| Pure modules import no GPU or DOM API | ESLint element rule `engine-pure` | `mise run check` |
| TSDoc on every function, class and method | `eslint-plugin-jsdoc` | `mise run check` |
| Strict types | `tsc --noEmit`, `strict: true` | `mise run check` |
| WGSL compiles | build-time shader validation (spike S4) | `mise run build`, `mise run check` |
| Rust: no I/O in pure crates | `clippy.toml` disallowed items and a `cargo metadata` check | `mise run check` |
| Rust docs, style and lints | `#![deny(missing_docs)]`, rustfmt, clippy pedantic with `-D warnings` | `mise run check` |
| Coverage thresholds | vitest coverage, `cargo llvm-cov --fail-under-lines 90` | `mise run test` |
| Shell JavaScript budget | `scripts/bundle-size.mjs` | `mise run check` |
| Module cycles and layer rules | dependency-cruiser | `mise run check` and CI |
| Rust licences, advisories, banned crates | cargo-deny | `mise run check` |
| Mutation testing of pure engine modules | Stryker, incremental; full run weekly | weekly job, `mise run test:mutation` |
| Commit messages and hooks | lefthook (pre-commit), commitlint (Conventional Commits) | local hooks |

## 2. What changes

- The renderer is replaced: own WebGPU engine `@wowmap/engine` (`packages/engine`). The MapLibre GL JS and WebGL2 renderer is removed.
- The UI is rebuilt as `apps/web` (capability `map-ui`).
- The importer is rewritten in Rust (`crates/`). Python stages are retired one by one after parity.
- Asset formats change: KTX2 textures everywhere, `WMB2` v3, versioned schemas.
- Search moves to the API.
- The following are unchanged: Hono API, Postgres/PostGIS schema (plus the search migration), annotations API, log viewer, i18n es/en, mise tasks, Docker Compose (plus `web` for Caddy).

## 3. Decisions

Each decision has one line of rationale.

| # | Area | Decision | Why |
|---|---|---|---|
| D1 | Renderer | Own WebGPU engine. No MapLibre, three.js or deck.gl. | Control of uploads, instancing and memory; planar world. |
| D2 | Browsers | WebGPU only. Without it: translated message. | One render path to test and keep fast. |
| D3 | Texture format | Per device: BC, else ASTC, else ETC2. | Best format per GPU. |
| D4 | Importer language | Rust only. Cargo workspace `crates/`, CLI `wowmap-import`, same subcommands as Python. | One toolchain, real threads. |
| D5 | Parallelism | rayon in every stage; progress per stage. | All cores. |
| D6 | Importer logs | `tracing` + `tracing-opentelemetry`, JSON lines with the Python importer's keys and event names. | Log viewer works unchanged. |
| D7 | Python retirement | A stage is removed after golden tests and real-data parity pass. | No big-bang switch. |
| D8 | Impostor bake | wgpu (native). moderngl and EGL removed. | One shader model; no Python GPU stack. |
| D9 | Rust rules | `#![deny(missing_docs)]`, clippy pedantic, rustfmt. | Every item documented. |
| D10 | Textures | KTX2 (Basis UASTC + Zstd) for building textures and imagery. WebP for fallback and export only. | Per-texture WebP decode and RGBA upload are the bottleneck of tile loading. |
| D11 | Meshes | `WMB2` v3: meshoptimizer-compressed vertex and index streams. | Smaller transfers, fast decode. |
| D12 | Formats | Every format has a version field and a schema in `specs/formats/<name>.md`. | Stable contract between importer and engine. |
| D13 | Labels | MSDF atlases at build time, WGSL rendering, one draw per batch. Icons in a KTX2 atlas. Glyphs: es and en, accents, ñ. Font under OFL. | Sharp at any zoom and tilt. |
| D14 | Search | Postgres `tsvector`, `pg_trgm`, `unaccent`; es and en. Typed endpoint; client cache per query. | One source of truth; accent-insensitive. |
| D15 | Workers | Worker pool. `SharedArrayBuffer` where measured (needs COOP and COEP). Transferables otherwise. | Zero-copy where it helps. |
| D16 | Serving | Vite on the host in dev. Production: Caddy in Docker at `127.0.0.1:3100`, HTTP/2 and HTTP/3, Brotli and Zstd, immutable caching, COOP and COEP. | Standard static serving with the required isolation headers. |
| D17 | World | One world space (existing layout). Animated fly-to between continents. Dungeons as separate map spaces later. | Matches the data layout. |
| D18 | URL state | Camera, layers and map in the URL hash. | Shareable views. |
| D19 | Quality gates | ESLint flat config (jsdoc, boundaries), `tsc` strict, WGSL build validation, clippy, rustfmt, docs. All in `mise run check`. | Every rule is machine-checked. |
| D20 | Testing | vitest; Dawn-based `webgpu` for headless GPU; Playwright visual regression; `mise run bench` with fail-on-regression. | Section 1.2. |
| D21 | UI state | Svelte 5 runes. Engine talks through typed commands and events. No shared mutable state. | Decoupling. |
| D22 | Future-proofing | WebGPU is a W3C standard in all major engines. The engine owns rendering. Dependencies are small and sit behind our interfaces. shadcn-svelte is copied source, not a runtime dependency. | No forced platform switch. |
| D23 | UI stack | Svelte 5 + Vite SPA, shadcn-svelte (Bits UI), Tailwind CSS v4 tokens, dark default. No SSR. | Alternative React + shadcn/ui rejected: larger runtime, no reuse of the Svelte UI. |
| D24 | Fast load and animation | Lazy engine chunk; GPU request starts at boot; lazy panels; shell at most 150 KB gzip; first pixels under 1.5 s warm; one engine clock; on-demand rendering. | Owner requirement. |
| D25 | Monorepo | pnpm workspaces (`api`, `apps/web`, `packages/*`) and a Cargo workspace, both driven by mise. No Turborepo or Nx. | Two package managers, one task runner. |
| D26 | Coast field | Baked by the importer as a versioned file. Not computed at startup. | Faster startup. |
| D27 | No compressed format | RGBA8 within the VRAM budget, with a warning. | The map keeps working; the warning makes the cost visible. |
| D28 | Telemetry | OpenTelemetry logs and traces in UI, engine, API and Rust; `traceparent` propagates end to end. In development a local OpenTelemetry Collector (Docker) writes gitignored JSONL, queried by `mise run traces`. Console output is a dev mirror only. | One correlated view for the owner and for agents. |
| D29 | Compose | Docker keeps `db`, `api`, `logs`, `importer`; adds `web` (Caddy) and `otel-collector`. Vite stays on the host in development. | Follows D16 and D28. |
| D30 | Renaming | Capabilities are `map-renderer` (engine) and `map-ui` (app). | Names match the packages. |
| D31 | Agentic setup | Instructions, SDD, Claude Code and Gemini configuration, subagents, guardrails, CI and tooling as in `design.md` section 20. | One workflow for the owner and for agents. |
| D32 | Benchmark gate | `mise run bench` runs locally on the GPU machine and is required before merging engine changes. Hosted CI runs correctness checks only. | Hosted runners have no reference GPU. |

## 4. Spikes

Spikes are time-boxed. Each records its result in `validation.md` section SP.

| Spike | Question | Pass criterion |
|---|---|---|
| S1 | Does the Dawn-based `webgpu` npm package run headless WebGPU tests on the reference machine (RX 7900 XTX, Windows)? | Compute and render results match expected values in vitest. |
| S2 | Draw granularity: one indirect draw per species and LOD bucket, or per page. Views per side: 8 x 8 or 16 x 16. | Measured draw count and frame time in the Elwynn scenario; result recorded in `validation.md` section SP. |
| S3 | MSDF generator (msdfgen, MIT) and OFL font covering es and en. | Atlas and metrics build at build time for the es and en character sets. |
| S4 | WGSL validator: naga CLI, or Dawn through the `webgpu` package. | Every shader in `packages/engine` validated; a broken shader fails the build. |
| S5 | KTX2 for small building textures: overhead and transcode time. | Worker transcode time acceptable; no frame-time regression in the Elwynn scenario. |
| S6 | meshoptimizer WASM decode in workers. | Decode time per tile within the worker budget. |
| S7 | Where `SharedArrayBuffer` gains. | Measured gain on a named path; otherwise transferables only. |
| S8 | wgpu impostor atlas against the Python (moderngl) output. | Decoded content within the error bound. |
| S9 | Chrome WebGPU flags that Playwright needs on the reference Windows machine. | Headless WebGPU adapter available to Playwright; flags recorded in the tooling setup. |
| S10 | Loop-guard field of the Claude Code Stop hook input (expected `stop_hook_active`). | Field confirmed on the installed Claude Code version; the Stop hook does not block a second time when the field is set. |

## 5. Feature parity

Features to re-implement, with their target phase.

| Feature | Target | Phase |
|---|---|---|
| Imagery pyramid z0 to z8, 512 px, 2 overzoom levels | KTX2 quadtree | A |
| Planar world | Native | A |
| 2.5D terrain from DEM, exaggeration 0.55 | Vertex-shader heightfield | A |
| Hillshade, shadow-only | Shader from DEM | B |
| Continent picker (Kalimdor, World, Zephras Isle, Eastern Kingdoms), eased fly-to | Animated | A |
| 2D and 2.5D (pitch 0 and 52 degrees), max pitch 60, rotate, compass | One camera, tilt factor | A |
| WASD pan 650 px/s, 2.0x with Shift | Input intents | A |
| Buildings toggle | Layer | B |
| Coordinate grid 0..128, steps 8/4/1, terrain-following lines, axis labels, cursor readout | Overlay; labels MSDF | D |
| Loading-chunks debug overlay (on by default in every build, session-only, not restored from storage) | Stats and overlay | A |
| Annotations: pin, rect, polygon, arrow; toolbar, drawer, PNG snapshot | UI on the overlay layer; API unchanged | D |
| Liquids by category (ocean, lake, river, swamp, lava, fel, tar) | Water layer | B |
| Coastal bathymetry and shore foam | Water layer with coast field (D26) | B |
| Water on terrain | Vertex-shader draping; no render-to-texture | B |
| The Maelstrom | Water layer | B |
| Reduced motion | Engine clock | A |
| Buildings: sun 315 degrees, animated city liquids | Buildings layer | B |
| Continent LOD0 silhouettes below zoom 5.5 | Buildings layer | B |
| Foliage impostors, near meshes, contact shadows | Foliage layer | C |
| Trees toggle, Realistic style, Map style preset | Style settings | C |
| Options menu (Buildings, Trees, Grid, FPS, Development) | Lazy panel | A |
| Splash "AZEROTH ATLAS" and bottom loading pill | CSS splash | A |
| i18n es and en, remembered language | UI | A |
| "Run `mise run import`" message | UI | A |
| Build metadata in UI and annotation context | UI and API | A |
| Offline operation | Kept (L6 in `spec-delta.md`) | A |
| Points, routes, transports | Layers on the engine | D |
| Search and mob card | `map-search` and `map-ui` | D |

## 6. Animation (summary)

- One engine clock for all animation. Pause, time scale, reduced motion.
- On-demand rendering. Idle means no frame callbacks and no GPU submissions.
- Water, wind, pulses and transports are evaluated in shaders from the clock.
- UI motion uses tokens; only `transform` and `opacity` animate.
- Requirements: `spec-delta.md`, `map-renderer`, requirement "Animation" (A1 to A10). Checks: `validation.md` section A.

## 7. Risks

| Risk | Mitigation |
|---|---|
| WebKit BC issue on iOS; Firefox ASTC bug | Per-format test paths. |
| `indirect-first-instance` and `timestamp-query` are optional | Fallback draw path without `firstInstance`; timestamps used only when present. |
| No bindless textures in WebGPU core (to verify) | `texture_2d_array` slots. |
| Custom engine effort | Phase gates; the reference scenario from phase A; section 1.2 test rules. |
| Importer drift from Python | Golden tests and real-data parity before each retirement. |
| Format migration changes data on disk | Versioned formats; per-map migration; old readers kept until verified. |

## 8. Phasing

- **Phase A:** monorepo, interfaces and composition root, engine skeleton, workers, KTX2 imagery and terrain for one continent, UI shell, fast-load rules, quality gates, spikes S1 to S8.
- **Phase B:** buildings (KTX2 textures, `WMB2` v3), water, coast field, hillshade.
- **Phase C:** foliage (GPU culling, indirect draws, impostors, near meshes), contact shadows.
- **Phase D:** overlays, picking, MSDF labels, annotation tools, points, routes, transports, search.
- **Importer track:** benchmark, `wowread`, `bakers`, `cli`, wgpu impostor, Python retirement. Runs alongside.

## 9. Open items

Only the spikes in section 4 are open. A failed spike changes its decision through a new entry in `spec-delta.md`.
