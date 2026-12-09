# Handoff: wow-map WebGPU Renderer (2026-12-08)

Read `AGENTS.md` and `specs/` first. Talk to the owner in Spanish; everything in the repo is in English.
**Never read `.me/sessions/`.**

## Where we are
- **Branch:** `feat/webgpu-renderer`
- **Worktree:** `X:\Github\Personal\worktrees\wow-map\webgpu-renderer`
- **Legacy WebGL2 / MapLibre viewer:** archived at git tag `archive/webgl-renderer` and removed from this branch (`web/` replaced by `apps/web/` + `packages/engine/`). WebGPU is mandatory with no WebGL fallback.

## What has been built
1. **Specs & Constitution:**
   - Full `specs/changes/webgpu-architecture/` (`proposal.md`, `design.md`, `spec-delta.md`, `tasks.md`, `validation.md`).
   - Updated `specs/constitution/roadmap.md` and `specs/constitution/tech-stack.md` to Phase W (A–D + Importer track).
2. **Tooling & Serving Infrastructure:**
   - `mise.toml` quality gates (`lint`, `typecheck`, `boundaries`, `check-specs`, `rust:check`, `crates:check`, `deny`, `bundle-size`, `traces`).
   - `docker-compose.yml` + `docker/web/Caddyfile` (HTTP/2 + HTTP/3, Brotli/Zstd, `COOP: same-origin`, `COEP: require-corp`, `204` for missing tiles) + `otel-collector` writing traces to `.me/traces/`.
3. **Svelte 5 UI Shell (`apps/web/`):**
   - `App.svelte`, `UnsupportedScreen.svelte`, `NoDataScreen.svelte`, `TopBar`, lazy `OptionsPanel`, `FpsBadge`, `LoadingPill`, `MapControls`, and `EngineBridge` (`apps/web/src/lib/engine-bridge.ts`).
4. **Core Engine (`packages/engine/src/`):**
   - `core/` (`compose.ts`, `engine.ts`, `layer.ts`) with singleton-free composition, layer lifecycle (`init`, `update`, `encode` across `compute`, `opaque`, `shadows`, `transparent`), and `device.lost` recovery.
   - `device/` (`request-device.ts`, `device-adapter.ts`), `clock/frame-loop.ts` (on-demand), `camera/` (float64 planar + RTC), `tiles/` (pure quadtree `TilePlanner`), `resources/` + `budget/` (LRU VRAM + 2 MiB / 4 ms upload budget), `workers/` (`decode.worker.ts`, `decode-jobs.ts` for `ktx2`, `webp`, `png-terrain`, `wmb2`, `wti1`, `wmsh`, `index.json`).
   - **WIP Layers (`packages/engine/src/layers/`):** initial implementations with `.wgsl` shaders, `adapter.ts`, `planner.ts`, and `layer.ts` for `imagery`, `terrain`, `grid`, and `loading-chunks` (not yet wired into `EngineBridge`).
5. **Rust Importer (`crates/`):**
   - `crates/wowread`: pure parsers (`blte`, `archive`, `index`, `encoding`, `root`, `casc`, `build_info`, `chunk`, `wdt`, `adt`, `listfile`, `blp`).
   - `crates/bakers`: `terrain_hd`, `terrain_rgb`, `tiles`, `ktx2`, `webp`, `world`, `pillow_resample.rs`, plus `dem.rs`, `liquids.rs`, `foliage/`, `buildings/`.
   - `crates/impostor`: headless wgpu 31 baker (`gpu.rs`) with ray AO, mips, and UASTC KTX2.
   - `crates/cli`: `terrain --no-db` wired in `main.rs` with OTLP tracing.

## Pending / Next steps
1. **Wire & verify Phase A layers:** register `imagery`, `terrain`, `grid`, and `loading-chunks` from `packages/engine/src/layers/` into `apps/web/src/lib/engine-bridge.ts`, run spikes `S1`–`S10`, and benchmark with `mise run bench`.
2. **Wire Rust workspace:** add `crates/impostor` to root `Cargo.toml` members, export `dem`, `liquids`, `foliage`, and `buildings` in `crates/bakers/src/lib.rs`, and wire remaining CLI subcommands in `crates/cli/src/main.rs`.
3. **Continue Phases B–D & Validation:** buildings (`WMB2` v3), liquids + `coast.bin` + hillshade (Phase B), compute/indirect foliage (Phase C), picking/MSDF labels/annotations/search (Phase D), and `specs/changes/webgpu-architecture/validation.md` (`Pending`).
