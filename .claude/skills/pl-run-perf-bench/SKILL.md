---
name: pl-run-perf-bench
description: Run the Vitest perf-stress suite and the live WebGPU Elwynn performance benchmark (mise run bench) on the GPU machine, then compare against the stored baseline. Use before merging any engine change, or when a frame-time, upload or VRAM regression is suspected.
disable-model-invocation: true
---

# Performance bench

The bench needs a real GPU and runs on the owner's machine. Hosted CI never runs it. Targets and the baseline are
defined in `specs/changes/webgpu-architecture/validation.md`, section P. Read that section first.

## Steps

1. Run the deterministic Vitest perf-stress gate first:
   `pnpm exec vitest run packages/engine/src/perf-stress.test.ts apps/web/src/lib/perf-stress.test.ts`.
2. Confirm the machine: WebGPU is enabled in Chrome/Chromium (spike S9 flags) and no other GPU-heavy app is running.
   Run `mise run bench` (VSync) and `pnpm -C apps/web run bench -- --uncapped --screenshot <png>` (or pass
   `--base-url <url>` against a live stack).
3. Verify the benchmark covers all four stress scenarios:
   - startup and first-tile latency (`< 1.5 s`) with `0` Dawn lazy-clear warnings;
   - continuous 2D/2.5D pan and zoom without input-sleep gaps;
   - rapid `z3 <-> z11` zoom, spin and eviction churn burst;
   - 5 s stationary idle (`0` rAF frames, `0` GPU submits).
4. Inspect the captured screenshot visually for Terrain-RGB spike seams, back-face culling holes, overlap defects, and
   a truthful presentation FPS HUD.
5. Report presentation FPS (avg, p5/p95/p99), rAF CPU time, long tasks (`> 8 ms`), startup latency, lazy-clear
   warnings, idle frames/submits, transferred bytes, and VRAM per class against `validation.md` section P and the
   stored baseline (with percent difference).
6. A regression past any threshold in `validation.md` fails the bench. Report it; do not change the threshold or update
   the baseline without the owner's approval. Attach the JSON summary (no game data) to the pull request.

## Notes

- Engine PRs require both a passing Vitest perf-stress run and a live bench result before merge.
- Use the Chrome DevTools MCP for a CPU profile when a metric regresses; keep the trace outside the repository.
- Telemetry of the run goes to `.me/traces/` (gitignored); read it with `mise run traces`.
