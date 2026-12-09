# AGENTS.md (packages/engine)

`@wowmap/engine`: the WebGPU renderer. Framework-agnostic: no Svelte, no UI code, and no DOM global in pure modules.
The root `AGENTS.md` rules apply here too.

Docs: `docs/webgpu-architecture.md` (sections 3 to 12, 18 and 19), `docs/perf-validation.md`.

## Commands (run from the repository root)

- `mise run typecheck`, `mise run lint`, `mise run boundaries`: static checks.
- `mise run test`: vitest (pure modules, layer contract tests, headless WebGPU tests).
- `mise run test:mutation`: Stryker on the pure modules.
- `mise run bench`: performance scenario, GPU machine only. Engine changes need a bench result on the pull request.

## Layout

- `src/index.ts`: the only public entry. `src/core/compose.ts`: the composition root, the only place that wires adapters.
- `src/core/`: interfaces.
- Pure: `src/{tiles,camera,budget,formats,stats}/`, `src/clock/{clock,easing}.ts`, `src/resources/{registry,vram-lru}.ts`.
- Adapters: `src/{device,workers,log}/`, `src/clock/frame-loop.ts`, `src/resources/{texture-pool,buffer-pool}.ts`.
- Layers: `src/layers/<name>/`. `planner.ts` is pure; `adapter.ts` and `layer.ts` use the GPU.
- Use the `pl-add-engine-layer` skill to add a layer.

## Hard constraints

- Pure modules and every `planner.ts` use no WebGPU, DOM, `self`, `navigator` or `performance` global.
- A layer imports `core/`, pure modules and its own folder. Never another layer, `device/`, or `compose.ts`.
- No singletons and no global reads: constructors take interfaces; `compose.ts` passes the values down.
- Never import `apps/web` or `@wowmap/api-client`.
- Every function, class and method has TSDoc with parameters, return value and errors.
- Shaders are `.wgsl` files; the build validates them.
- Logs go through the logger in `src/log/`: JSON lines with trace context; no secrets.
- Write per-frame uniform and instance buffers directly via `device.queue.writeBuffer` from pre-allocated reusable scratch typed arrays; never route per-frame camera or instance writes through the FIFO tile `UploadQueue` (`ctx.uploads`).
- Never CPU zero-fill multi-layer `2d-array` textures on startup; rely on `TexturePool.allocate()` single-encoder GPU zero-clear and keep Dawn lazy-clear warnings at 0.
- Never set `needsFrame: true` from per-frame uniform writes that drain in the same frame; preserve 0 rAF frames and 0 GPU submits during stationary idle.
- Skip empty compute passes when no active layer uses compute.
- Keep `camera/` and `tiles/` hot paths cached and allocation-free per frame.
- Reuse a persistent `OffscreenCanvas` per decode worker and omit per-tile debug `postMessage` logs on hot paths.
