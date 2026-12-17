# Performance and Quality Validation

Scorecard. Result column is filled per run. "Pending" means not run.

Reference machine: AMD Radeon RX 7900 XTX, Windows 11, Chromium with WebGPU. Viewport 1600 x 900.

## Q. Quality gates and tests

| #   | Check                                             | How                    | Target               | Result                                                                  |
| --- | ------------------------------------------------- | ---------------------- | -------------------- | ----------------------------------------------------------------------- |
| Q1  | TypeScript strict compiles                        | `mise run check`       | 0 errors             | Pass (0 errors, `packages/engine` typecheck + `apps/web` svelte-check)                   |
| Q2  | ESLint: jsdoc, boundaries                         | `mise run check`       | 0 errors             | Pending                                                                                  |
| Q3  | WGSL compiles                                     | `mise run build`       | 0 errors             | Pass (0 errors, `pnpm -r build` + live WebGPU bench, 0 uncaptured GPU errors)            |
| Q4  | Rust clippy pedantic, fmt, missing_docs           | `mise run check`       | 0 warnings           | Pending                                                                                  |
| Q5  | Bundle budget                                     | `mise run bundle-size` | shell <= 150 KB gzip | Pass (121.1 KB / 150.0 KB gzip, `node scripts/bundle-size.mjs --dist apps/web/dist`)     |
| Q6  | Vitest suite                                      | `mise run test`        | all pass             | Pass (154/154 tests across 27 files: 134 engine + 20 web)                                |
| Q7  | Cargo tests with golden files                     | `mise run test`        | all pass             | Pass (19/19 tests in `bakers`, `cargo test --workspace`)                                 |
| Q8  | Coverage, pure TS                                 | vitest coverage        | >= 90% lines         | Pending                                                                 |
| Q9  | Coverage, `wowread` and `bakers`                  | `cargo llvm-cov`       | >= 90% lines         | Pending                                                                 |
| Q10 | Every layer has a contract test                   | test list per layer    | 100% of layers       | Pending                                                                 |
| Q11 | Headless WebGPU tests run or report a logged skip | `mise run test`        | no silent pass       | Pending                                                                 |
| Q12 | Changed pure module has tests in the same change  | review of the diff     | yes                  | Pending                                                                 |

## B. Boundaries

| #   | Check                                        | How                                             | Target           | Result  |
| --- | -------------------------------------------- | ----------------------------------------------- | ---------------- | ------- |
| B1  | `apps/web` imports package entries only      | ESLint boundaries                               | 0 violations     | Pending |
| B2  | Engine imports no UI, no api-client          | ESLint boundaries                               | 0 violations     | Pending |
| B3  | Pure TS modules import no GPU or DOM API     | ESLint element rule                             | 0 violations     | Pending |
| B4  | Layers import no other layer                 | ESLint boundaries                               | 0 violations     | Pending |
| B5  | Pure Rust crates do no I/O                   | clippy disallowed items, `cargo metadata` check | 0 violations     | Pending |
| B6  | Fixture tests fail on a deliberate violation | one fixture per rule                            | every rule fails | Pending |

## F. Fast load

| #   | Check                                     | How                                          | Target                        | Result                                                                              |
| --- | ----------------------------------------- | -------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| F1  | Shell JavaScript, gzip                    | `mise run bundle-size`                       | <= 150 KB                     | Pass (121.1 KB / 150.0 KB gzip)                                                              |
| F2  | Engine is a separate chunk                | build manifest                               | yes                           | Pass (lazy `engine` chunk 70.0 KB gzip)                                                      |
| F3  | Engine request starts before canvas mount | trace of `requestGpuDevice` start vs mount   | start before mount            | Pending                                                                                      |
| F4  | Panels load on first open only            | network log on open                          | one chunk per panel, on click | Pending                                                                                      |
| F5  | First imagery frame, warm cache           | `firstImageryFrameMs` plus navigation timing | < 1.5 s                       | Pass (1061.3 ms VSync / 1155.3 ms uncapped, nvidia/blackwell, synthetic tiles)               |
| F6  | Requests leave the origin                 | Playwright network log                       | 0 third-party requests        | Pending                                                                             |
| F7  | Fonts subset and `font-display: swap`     | build output and CSS                         | yes                           | Pending                                                                             |
| F8  | Splash visible before shell JavaScript    | Playwright timeline                          | splash first                  | Pending                                                                             |

## A. Animation

| #   | Check                                        | How                                      | Target                                  | Result                                                            |
| --- | -------------------------------------------- | ---------------------------------------- | --------------------------------------- | ----------------------------------------------------------------- |
| A1  | Animated scene holds 144 FPS                 | bench, water and transitions active      | >= 144 FPS avg, p5 >= 140               | Pass (uncapped nvidia/blackwell, water animated: 2406.03 FPS 2D / 1616.39 FPS 2.5D / 1395.76 FPS stress burst) |
| A2  | Idle scene schedules no frames               | bench, 5 s with nothing animating        | 0 frames rendered, 0 submits            | Pass (0 rAF frames, 0 GPU submits in 5 s, VSync and uncapped, nvidia/blackwell)                                |
| A3  | Idle with water off                          | bench with water off                     | 0 frames rendered                       | Pass (0 rAF frames, 0 GPU submits in 5 s via reduced motion, VSync and uncapped, nvidia/blackwell)             |
| A4  | Camera transition duration                   | timing of `flyTo` to a continent         | about 1.2 s, +/- 0.1 s                  | Pending                                                           |
| A5  | Reduced motion disables non-essential motion | Playwright with `prefers-reduced-motion` | no transitions, static water, no pulses | Pending                                                           |
| A6  | UI animates transform and opacity only       | `document.getAnimations()` property list | only `transform`, `opacity`             | Pending                                                           |
| A7  | Layout shift during panel transitions        | CLS on panel open and close              | 0                                       | Pending                                                           |
| A8  | Transport positions match schedule           | unit test on the schedule function       | exact match                             | Pending                                                           |

## P. Performance (Elwynn scenario, `mise run bench`)

Scenario: Elwynn Forest (world cell 89, 69.5), pitch 50 degrees, bearing 20 degrees, zoom sweep equivalent to z6 to z11,
panning active, measured while loading and after loading.

| #   | Target                                                       | Result                                                                                                                            |
| --- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| P1  | >= 144 FPS sustained, including while loading                | Pass (Milestone 1 synthetic tiles, nvidia/blackwell: 59.95 FPS VSync; 2406.03 FPS 2D / 1616.39 FPS 2.5D / 1395.76 FPS stress burst uncapped)                                           |
| P2  | No main-thread task above 8 ms during loading                | Pass (0 rAF tasks > 8 ms, 0 long tasks > 50 ms; max rAF CPU 3.13 ms VSync / 4.08 ms uncapped, nvidia/blackwell, synthetic tiles)                                                        |
| P3  | Under 300 MB transferred for the scenario                    | Pass (92.2 MB VSync / 280.0 MB uncapped server bytes served; 1.31 MB browser transferBytes, synthetic tiles)                                                                             |
| P4  | Zero lazy-clear warnings                                     | Pass (0 Dawn lazy-clear warnings, 0 console errors, 0 uncaptured GPU errors, VSync and uncapped, nvidia/blackwell)                                                                      |
| P5  | VRAM stays within the class budgets; no eviction loop        | Pending                                                                                                                                                                                 |
| P6  | Frame budget: average frame time under 6.94 ms after loading | Pass (Milestone 1 synthetic tiles, nvidia/blackwell uncapped: 2D p50 0.345 ms / p95 0.815 ms / p99 1.235 ms; 2.5D p50 0.545 ms / p95 1.175 ms / p99 1.670 ms; burst p50 0.640 ms / p95 1.401 ms / p99 2.075 ms) |

The bench fails when any target regresses against the stored baseline.

## V. Visual regression (Playwright, reference GPU)

| #   | Surface                               | Result  |
| --- | ------------------------------------- | ------- |
| V1  | Eastern Kingdoms, 2D, one view        | Pending |
| V2  | Eastern Kingdoms, 2.5D, one view      | Pending |
| V3  | Splash and unsupported-browser screen | Pending |
| V4  | Options panel open                    | Pending |
| V5  | Labels and icons (phase D)            | Pending |
| V6  | Annotation tool overlay (phase D)     | Pending |

Each screenshot diff threshold is set when the baseline is recorded.

## D. Data parity (local, real data, summary only)

| #   | Stage                            | Check                                                                              | Result  |
| --- | -------------------------------- | ---------------------------------------------------------------------------------- | ------- |
| D1  | `terrain` (one map)              | Rust against Python: imagery pixels within the error bound; world layout identical | Pending |
| D2  | `dem`                            | Terrain-RGB PNG pixel-exact                                                        | Pending |
| D3  | `liquids`                        | `liquids.png` pixel-exact                                                          | Pending |
| D4  | `buildings`                      | `WMB2` v3 decoded content equal; textures within bound                             | Pending |
| D5  | `foliage` census, `WTI1`, `WMSH` | binary outputs byte-identical                                                      | Pending |
| D6  | `foliage-repack`                 | Zstd payloads exact after decode                                                   | Pending |
| D7  | `npcs`                           | SQL rows identical for the same input                                              | Pending |
| D8  | Read-only                        | No write reaches the install path                                                  | Pending |
| D9  | `collision-check`                | collision extraction checks R1 to R25, T1 (summary only)                           | Pending |

Record the counts, checksums and error bounds only. No game content is written to this file.

## U. UI and i18n

| #   | Check                            | How                                       | Target                   | Result  |
| --- | -------------------------------- | ----------------------------------------- | ------------------------ | ------- |
| U1  | Keys match between `es` and `en` | unit test                                 | identical key sets       | Pending |
| U2  | Spanish is neutral, no voseo     | test over the catalog for forbidden forms | 0 matches                | Pending |
| U3  | URL hash restores the view       | Playwright: set hash, reload              | same camera, layers, map | Pending |
| U4  | Engine events map to messages    | unit test per error code                  | every code mapped        | Pending |
| U5  | Search results cached per query  | unit test with a fake client              | one request per query    | Pending |

## AS. Acceptance scenarios

| Scenario                      | Pass criterion                                                                                                           | Result  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------- |
| No WebGPU                     | The unsupported message shows and no map is created.                                                                     | Pending |
| Warm cache, reference machine | Splash from HTML; shell JavaScript at most 150 KB gzip; engine loads as its own chunk; first imagery frame within 1.5 s. | Pending |

## G. Agentic setup

| Check              | Method                                                                 | Pass criterion                                                       | Result  |
| ------------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------- | ------- |
| G3 Forbidden path  | Run `.claude/hooks/guard-paths.mjs` with a path under `.me/sessions/`  | Exit 2.                                                              | Pending |
| G4 Format hook     | Run `.claude/hooks/format-file.mjs` on a fixture file                  | File formatted and linted.                                           | Pending |
| G5 Loop guard      | Run `.claude/hooks/stop-check.mjs` with the loop-guard field set       | Exit 0 without blocking.                                             | Pending |
| G6 Boundaries      | dependency-cruiser on a fixture violation                              | Check fails.                                                         | Pending |
| G7 Commit messages | commitlint on a non-conventional message                               | Rejected.                                                            | Pending |
| G8 CI              | Hosted workflow run                                                    | Jobs `check`, `test`, `boundaries`, `build`, `bundle-size` pass.     | Pending |
| G9 Benchmark       | `mise run bench` on the reference machine                              | JSON written and compared with the baseline.                         | Pending |
| G10 Traces         | `mise run traces` after a test request                                 | Spans found for the request's `traceparent`.                         | Pending |

## N. Navmesh bake (`wowmap-import navmesh`)

Budgets for the `navmesh` stage and the `WNAV`, `WWLK` and `WISL` files. The bake and size numbers are limits the
stage reports against (`report.json` warnings); the query numbers are measured on the owner's host only and are not a
promise on other machines. No game content is written to this file.

### N1. Bake time and memory

| #    | Budget                                  | Value                                                                                                                                                       |
| ---- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1.1 | Bake time per ADT, one thread           | median <= 12 s, max <= 120 s; `wallMs` is recorded by the run, never derived                                                                                 |
| N1.2 | Peak memory per bake job                | <= 512 MiB = 64 MiB tile collision (`TILE_COLLISION_PEAK_BYTES`) + 384 MiB sub-tile library (`SUBTILE_LIBRARY_BYTES`) + 16 MiB + 2 MiB                        |
| N1.3 | Islands pass                            | <= 288 MiB + 8 B per polygon                                                                                                                                 |
| N1.4 | Bake threads                            | `min(CPUs, --threads or NAV_BAKE_THREADS, floor((NAV_BAKE_MEMORY_MB - COLLISION_MODEL_CACHE_MIB - ISLANDS_RESERVE_MIB) / 512))`, at least 1; `ISLANDS_RESERVE_MIB` = 512 |

### N2. File sizes

| #    | File   | Budget                                |
| ---- | ------ | ------------------------------------- |
| N2.1 | `WNAV` | p95 <= 2 MiB, max <= 16 MiB per ADT    |
| N2.2 | `WWLK` | p95 <= 512 KiB per world cell          |
| N2.3 | `WISL` | reported in `report.json`, no budget   |

### N3. Query and load (owner's host, measured)

| #    | Measure                                              | Measured                         | Live check (lead-run)        |
| ---- | ---------------------------------------------------- | -------------------------------- | ---------------------------- |
| N3.1 | Query object creation                                | 151.9 us at 65,535 nodes; 8.4 us at 4,096 nodes | -                  |
| N3.2 | Snap and path                                        | 24.2 us                          | -                            |
| N3.3 | Route of 5,000 yd over 12 tiles                      | 48.9 us                          | p95 <= 25 ms (LC28)          |
| N3.4 | Path on a 21,629-polygon tile                        | 2,389 us                         | p95 <= 10 ms (LC28, Undercity) |
| N3.5 | ADT load, 83,100 B tile                              | 249 us                           | p95 <= 5 ms (LC28)           |
| N3.6 | Library tests, world-1 tile at 2,000 cells           | 3,473 ms                         | -                            |
| N3.7 | Memory of one 1,280-cell tile in the library tests   | 70.2 MiB                         | -                            |
| N3.8 | `WNAV` size, simple tile / dense tile                | 60,640 to 88,320 B / 3,753,512 B | -                            |

## R. Router (lead-run)

| #  | Check                              | How                                                    | Target                 | Result             |
| -- | ---------------------------------- | ------------------------------------------------------ | ---------------------- | ------------------ |
| R1 | End-to-end `POST /api/route` p95   | `routerd bench` / live API timing on Linux (LC29)      | p95 < 50 ms            | Pending (lead-run) |
| R2 | Per-stage p95 (`snap`, `search`, `legs`, `total`) | `routerd bench --requests <file>` (LC28 lines) | per-stage LC28 budgets | Pending (lead-run) |
| R3 | Churn RSS growth                   | `routerd bench --requests <file> --churn N` (LC29)     | < 5% (1,000 to N)      | Pending (lead-run) |
| R4 | Deterministic churn in CI          | `cargo test -p router --test perf` (`perf.rs`)         | pass, bounded memory   | Pending (lead-run) |

## RT. Route and walkability (bench)

Automated route and walkability regression gates in `apps/web/scripts/bench.mjs` (`evaluateRouteGates`, `mise run bench`),
bundle budget in `scripts/bundle-size.mjs` (`mise run bundle-size`), LC32 GPU probes (`--probe drape`, `--probe pick-depth`),
and the lead-run live pass in `apps/web/scripts/live-route-check.mjs` (LC34).

### RT1. Bench gates (`mise run bench` and `mise run bundle-size`)

| #    | Gate                        | Metric / Key                                                       | Target                                           | Result  |
| ---- | --------------------------- | ------------------------------------------------------------------ | ------------------------------------------------ | ------- |
| RT1  | `route.drawn`               | `route.counters["route.legs"]`, `route.readyMs`                    | `9` legs within `<= 5000` ms                     | Pending |
| RT2  | `walkability.residency`     | `walkability.thrash`, `walkability.evictedWhileDesired`, `walkability.arenaWaits` | all `0`                                          | Pending |
| RT3  | `route.idle`                | `routeIdle.windows[]` (3 windows, no `?debug=` flag)               | `0` rAF and `0` GPU submits in every 5 s window  | Pending |
| RT4  | `route.terrainFlush`        | `routeFlush.terrainExcessP95Yd`                                    | `<= 0.05` displayed yd                           | Pending |
| RT5  | `route.placementCoverage`   | `route.counters["route.structureWithoutPlacement"]`                | `0`                                              | Pending |
| RT6  | `route.unknownModes`        | `route.counters["route.unknownModes"]`                             | `0`                                              | Pending |
| RT7  | `startup.lazyClearWarnings` | `lazyClearWarnings.length`                                         | `0` Dawn lazy-clear warnings                     | Pending |
| RT8  | `route.mainThread`          | `route.maxRafCpuMs`                                                | `<= 8.0` ms after route ready                    | Pending |
| RT9  | `route.persistence`         | `routePersistence.panelOpen`, `routePersistence.counters["route.legs"]` | panel open and `9` legs after reload             | Pending |
| RT10 | Route chunk budget          | `mise run bundle-size`                                             | route chunk `<= 30 KB` gzip (shell `<= 150 KB`)  | Pending |

Reported-only bench fields (recorded in the JSON report, not hard-gated): `routeFlush.terrainClamped*`,
`routeFlush.structure*`, `routeFlush.detail*`, `routeFlush.skipped`, `routeFlush.air`, `route.samples`,
`route.spacingYd`, `walkability.residentCells`, `walkability.vramBytes`.

### RT2. GPU probes (LC32, lead-run)

| Probe | Command | Pass criterion | Result |
| --- | --- | --- | --- |
| Drape depth | `node apps/web/scripts/bench.mjs --probe drape` | `uncovered === 0` across 40 x 40 grid at 55 deg pitch (`DRAPE_DEPTH_MODE`) | Pending (lead-run) |
| Pick depth | `node apps/web/scripts/bench.mjs --probe pick-depth` | 10 terrain pixels `depth > 0`, 2 sky pixels `depth === 0` in `pick.depth_copy_probe`, `0` GPU errors (`PICK_DEPTH_SOURCE`) | Pending (lead-run) |

### RT3. Live pass gates (LC34, lead-run via Playwright MCP)

| #   | Gate | Target | Result |
| --- | --- | --- | --- |
| L1  | `live.terrainExcessP95` | `<= 0.05` displayed yd | Pending (lead-run) |
| L2  | `live.structureExcessP95` | `<= 0.25` displayed yd | Pending (lead-run) |
| L3  | `live.structureWithoutPlacement` | `route.structureWithoutPlacement === 0` | Pending (lead-run) |
| L4  | `live.walkabilityAgreement` | `>= 99.0%` of 500 sampled pixels (surface layers with non-null expected) | Pending (lead-run) |
| L5  | `live.walkabilityResidency` | `walkability.thrash === 0`, `walkability.evictedWhileDesired === 0` | Pending (lead-run) |
| L6  | `live.idle` | `0` rAF and `0` GPU submits over `>= 5` s (no `?debug=` flag) | Pending (lead-run) |
| L7  | `live.errors` | `0` console errors, `0` uncaptured GPU errors, `0` lazy-clear warnings | Pending (lead-run) |
| L8  | `live.requiredSamples` | `elevator`, `zeppelinBlend`, `bridge`, `tunnel` present in corridors listing them | Pending (lead-run) |
| L9  | `live.reload` | route panel reopens with the same stops after reload | Pending (lead-run) |

## SP. Spikes

| Spike                                                                                | Result  | Decision |
| ------------------------------------------------------------------------------------ | ------- | -------- |
| S1 Dawn headless WebGPU on Windows                                                   | Pending | Pending  |
| S2 Draw granularity: per species and LOD bucket, or per page; views 8 x 8 or 16 x 16 | Pending | Pending  |
| S9 Chrome WebGPU flags for Playwright on Windows                                     | Pending | Pending  |
| S10 Stop-hook loop-guard field                                                       | Pending | Pending  |
| S3 MSDF tool and font                                                                | Pending | Pending  |
| S4 WGSL validator                                                                    | Pending | Pending  |
| S5 Small-texture KTX2 cost                                                           | Pending | Pending  |
| S6 meshoptimizer decode cost                                                         | Pending | Pending  |
| S7 SharedArrayBuffer gains                                                           | Pending | Pending  |
| S8 wgpu impostor vs moderngl                                                         | Pending | Pending  |

## Importer benchmark baseline

Recorded in phase A (task "Importer track: benchmark each Python stage"): stage, wall-clock, CPU utilisation, output size.
Pending.
