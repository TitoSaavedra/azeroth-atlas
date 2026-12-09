# AGENTS.md (packages/engine)

`@wowmap/engine`: the WebGPU renderer. Framework-agnostic: no Svelte, no UI code, and no DOM global in pure modules.
The root `AGENTS.md` rules apply here too.

Specs: `specs/changes/webgpu-architecture/design.md` (sections 3 to 12, 18 and 19).

## Commands (run from the repository root)
- `mise run typecheck`, `mise run lint`, `mise run boundaries`: static checks.
- `mise run test`: vitest (pure modules, layer contract tests, headless WebGPU tests).
- `mise run test:mutation`: Stryker on the pure modules.
- `mise run bench`: performance scenario, GPU machine only. Engine changes need a bench result on the pull request.

## Layout
- `src/index.ts`: the only public entry. `src/compose.ts`: the composition root, the only place that wires adapters.
- `src/core/`: interfaces.
- Pure: `src/{tiles,camera,budget,formats,stats}/`, `src/clock/{clock,easing}.ts`, `src/resources/{registry,vram-lru}.ts`.
- Adapters: `src/{device,workers,log}/`, `src/clock/frame-loop.ts`, `src/resources/{texture-pool,buffer-pool}.ts`.
- Layers: `src/layers/<name>/`. `planner.ts` is pure; `adapter.ts` and `layer.ts` use the GPU.
- Use the `engine-layer` skill to add a layer.

## Hard constraints
- Pure modules and every `planner.ts` use no WebGPU, DOM, `self`, `navigator` or `performance` global.
- A layer imports `core/`, pure modules and its own folder. Never another layer, `device/`, or `compose.ts`.
- No singletons and no global reads: constructors take interfaces; `compose.ts` passes the values down.
- Never import `apps/web` or `@wowmap/api-client`.
- Every function, class and method has TSDoc with parameters, return value and errors.
- Shaders are `.wgsl` files; the build validates them.
- Logs go through the logger in `src/log/`: JSON lines with trace context; no secrets.
