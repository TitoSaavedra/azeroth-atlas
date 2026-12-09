# Validation: webgpu-architecture

Scorecard. Result column is filled per run. "Pending" means not run.

Reference machine: AMD Radeon RX 7900 XTX, Windows 11, Chromium with WebGPU. Viewport 1600 x 900.

## Q. Quality gates and tests

| #   | Check                                             | How                    | Target               | Result                                                                  |
| --- | ------------------------------------------------- | ---------------------- | -------------------- | ----------------------------------------------------------------------- |
| Q1  | TypeScript strict compiles                        | `mise run check`       | 0 errors             | Pass (0 errors, `pnpm -r typecheck`, `ea73c19`)                         |
| Q2  | ESLint: jsdoc, boundaries                         | `mise run check`       | 0 errors             | Pending                                                                 |
| Q3  | WGSL compiles                                     | `mise run build`       | 0 errors             | Pass (Phase A WGSL: 0 errors, `pnpm -r build` + live WebGPU, `ea73c19`) |
| Q4  | Rust clippy pedantic, fmt, missing_docs           | `mise run check`       | 0 warnings           | Pending                                                                 |
| Q5  | Bundle budget                                     | `mise run bundle-size` | shell <= 150 KB gzip | Pass (116.4 KB / 150.0 KB gzip, `ea73c19`)                              |
| Q6  | Vitest suite                                      | `mise run test`        | all pass             | Pass (71/71 tests across 12 files, `ea73c19`)                           |
| Q7  | Cargo tests with golden files                     | `mise run test`        | all pass             | Pending                                                                 |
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
| F1  | Shell JavaScript, gzip                    | `mise run bundle-size`                       | <= 150 KB                     | Pass (116.4 KB / 150.0 KB gzip, `ea73c19`)                                          |
| F2  | Engine is a separate chunk                | build manifest                               | yes                           | Pass (lazy `engine` chunk 45.4 KB gzip, `ea73c19`)                                  |
| F3  | Engine request starts before canvas mount | trace of `requestGpuDevice` start vs mount   | start before mount            | Pending                                                                             |
| F4  | Panels load on first open only            | network log on open                          | one chunk per panel, on click | Pending                                                                             |
| F5  | First imagery frame, warm cache           | `firstImageryFrameMs` plus navigation timing | < 1.5 s                       | Pass (1004.7 ms VSync / 599.3 ms uncapped, RTX 5070 Ti, synthetic tiles, `ea73c19`) |
| F6  | Requests leave the origin                 | Playwright network log                       | 0 third-party requests        | Pending                                                                             |
| F7  | Fonts subset and `font-display: swap`     | build output and CSS                         | yes                           | Pending                                                                             |
| F8  | Splash visible before shell JavaScript    | Playwright timeline                          | splash first                  | Pending                                                                             |

## A. Animation

| #   | Check                                        | How                                      | Target                                  | Result                                                            |
| --- | -------------------------------------------- | ---------------------------------------- | --------------------------------------- | ----------------------------------------------------------------- |
| A1  | Animated scene holds 144 FPS                 | bench, water and transitions active      | >= 144 FPS avg, p5 >= 140               | Pending                                                           |
| A2  | Idle scene schedules no frames               | bench, 5 s with nothing animating        | 0 frames rendered, 0 submits            | Pass (0 rAF frames, 0 GPU submits in 5 s, RTX 5070 Ti, `ea73c19`) |
| A3  | Idle with water off                          | bench with water off                     | 0 frames rendered                       | Pass (0 rAF frames, 0 GPU submits in 5 s, RTX 5070 Ti, `ea73c19`) |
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
| P1  | >= 144 FPS sustained, including while loading                | Pass (Phase A synthetic tiles, RTX 5070 Ti, `ea73c19`: 60 FPS locked VSync; 2151.9 FPS 2D / 2246.7 FPS 2.5D uncapped)             |
| P2  | No main-thread task above 8 ms during loading                | Pass (0 tasks > 8 ms; max rAF CPU 3.10 ms VSync / 5.79 ms uncapped, RTX 5070 Ti, synthetic tiles, `ea73c19`)                      |
| P3  | Under 300 MB transferred for the scenario                    | Pending                                                                                                                           |
| P4  | Zero lazy-clear warnings                                     | Pass (0 Dawn lazy-clear warnings, VSync and uncapped, RTX 5070 Ti, `ea73c19`)                                                     |
| P5  | VRAM stays within the class budgets; no eviction loop        | Pending                                                                                                                           |
| P6  | Frame budget: average frame time under 6.94 ms after loading | Pass (Phase A synthetic tiles, RTX 5070 Ti uncapped, `ea73c19`: 2D p50 0.275 ms / p99 0.715 ms; 2.5D p50 0.320 ms / p99 0.795 ms) |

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

| Scenario                                        | Pass criterion                                                                                                           | Result                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| No WebGPU                                       | The unsupported message shows and no map is created.                                                                     | Pending                                                           |
| Warm cache, reference machine                   | Splash from HTML; shell JavaScript at most 150 KB gzip; engine loads as its own chunk; first imagery frame within 1.5 s. | Pending                                                           |
| Idle map (water off, no transition, no uploads) | No frame rendered and no GPU submission in 5 s.                                                                          | Pass (0 rAF frames, 0 GPU submits in 5 s, RTX 5070 Ti, `ea73c19`) |
| Continent pick                                  | Camera eases over about 1.2 s with no layout shift; instant under reduced motion.                                        | Pending                                                           |
| Device loss                                     | The map redraws from descriptors and the page keeps running.                                                             | Pending                                                           |
| Layer imports another layer                     | `mise run check` fails on the boundary check.                                                                            | Pending                                                           |
| Pure module change                              | Tests run without a browser; coverage at or above 90%.                                                                   | Pending                                                           |
| Rust stage parity                               | Unchanged formats byte-identical; changed formats within their error bounds.                                             | Pending                                                           |

## G. Agentic setup

| Check              | Method                                                           | Pass criterion                                                                  | Result                   |
| ------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------ |
| G1 Specs           | `mise run check-specs`                                           | Exit 0.                                                                         | Pass (exit 0, `ea73c19`) |
| G2 Delta rules     | `scripts/check-specs.test.mjs`                                   | Every invalid fixture is rejected.                                              | Pending                  |
| G3 Forbidden path  | Run `scripts/agent-guard.mjs` with a path under `.me/sessions/`  | Exit 2.                                                                         | Pending                  |
| G4 Format hook     | Run `scripts/agent-format.mjs` on a fixture file                 | File formatted and linted.                                                      | Pending                  |
| G5 Loop guard      | Run `scripts/agent-stop-check.mjs` with the loop-guard field set | Exit 0 without blocking.                                                        | Pending                  |
| G6 Boundaries      | dependency-cruiser on a fixture violation                        | Check fails.                                                                    | Pending                  |
| G7 Commit messages | commitlint on a non-conventional message                         | Rejected.                                                                       | Pending                  |
| G8 CI              | Hosted workflow run                                              | Jobs `check`, `test`, `check-specs`, `boundaries`, `build`, `bundle-size` pass. | Pending                  |
| G9 Benchmark       | `mise run bench` on the reference machine                        | JSON written and compared with the baseline.                                    | Pending                  |
| G10 Traces         | `mise run traces` after a test request                           | Spans found for the request's `traceparent`.                                    | Pending                  |

## SP. Spikes

| Spike                                                                                | Result  | Decision | Pending |
| ------------------------------------------------------------------------------------ | ------- | -------- | ------- |
| S1 Dawn headless WebGPU on Windows                                                   | Pending | Pending  | Pending |
| S2 Draw granularity: per species and LOD bucket, or per page; views 8 x 8 or 16 x 16 | Pending | Pending  | Pending |
| S9 Chrome WebGPU flags for Playwright on Windows                                     | Pending | Pending  | Pending |
| S10 Stop-hook loop-guard field                                                       | Pending | Pending  | Pending |
| S3 MSDF tool and font                                                                | Pending | Pending  | Pending |
| S4 WGSL validator                                                                    | Pending | Pending  | Pending |
| S5 Small-texture KTX2 cost                                                           | Pending | Pending  | Pending |
| S6 meshoptimizer decode cost                                                         | Pending | Pending  | Pending |
| S7 SharedArrayBuffer gains                                                           | Pending | Pending  | Pending |
| S8 wgpu impostor vs moderngl                                                         | Pending | Pending  | Pending |

## Importer benchmark baseline

Recorded in phase A (task "Importer track: benchmark each Python stage"): stage, wall-clock, CPU utilisation, output size.
Pending.
