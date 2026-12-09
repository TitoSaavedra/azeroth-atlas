---
name: perf-bench
description: Run the Elwynn performance scenario (mise run bench) on the GPU machine and compare the result with the stored baseline. Use before merging any engine change, or when a frame-time, upload or VRAM regression is suspected.
disable-model-invocation: true
---

# Performance bench

The bench needs a real GPU and runs on the owner's machine. Hosted CI never runs it. Targets and the baseline are
defined in `specs/changes/webgpu-architecture/validation.md`, section P. Read that section first.

## Steps
1. Confirm the machine: the browser has WebGPU enabled (spike S9 flags), the dev server is up (`mise run dev`), and no
   other GPU-heavy app is running.
2. Run `mise run bench`. It runs the Elwynn scenario with Playwright and writes its result as JSON.
3. Compare the result with the stored baseline named in `validation.md`, section P. Report:
   - FPS (average and 1% low), main-thread task time, transferred bytes, lazy-clear warnings, VRAM per resource class;
   - each metric against its target and against the baseline, with the difference in percent.
4. A regression past the threshold in `validation.md` fails the bench. Report it; do not change the threshold.
5. Do not update the baseline without the owner's approval. Attach the JSON summary (no game data) to the pull request.

## Notes
- Engine changes do not merge without a bench result on the pull request.
- Use the Chrome DevTools MCP for a CPU profile when a metric regresses; keep the trace outside the repository.
- Telemetry of the run goes to `.me/traces/` (gitignored); read it with `mise run traces`.
