---
name: pl-add-engine-layer
description: Scaffold a new renderer layer in packages/engine (planner, GPU adapter, layer lifecycle, contract test). Use when a layer such as imagery, water, buildings, foliage, overlay, labels or icons is added to the WebGPU engine.
disable-model-invocation: true
---

# Engine layer

Read first: `packages/engine/AGENTS.md`, `specs/changes/webgpu-architecture/design.md` sections 3, 7 and 18, and the
`map-renderer` requirements in the change's `spec-delta.md`. Use Context7 for any WebGPU API you write.

## Files

Create `packages/engine/src/layers/<name>/` with:

- `planner.ts`: the pure part (selection, LOD, state machine). Imports only `core/` and pure modules. No GPU or DOM
  global; `eslint.config.js` enforces it on every `planner.ts`.
- `adapter.ts`: the GPU part (pipelines, bind groups, passes). Imports `core/` interfaces and pure modules only.
- `layer.ts`: the `Layer` implementation (`init`, `update`, `encode`, `setLayerVisible`, `dispose`).
- `layer.contract.test.ts`: the contract test against a fake device (lifecycle, hidden-layer rule, `needsFrame`
  only when work is pending).
- `planner.test.ts`: unit tests of the planner.

## Rules

- Never import another layer, `device/`, the frame loop or `compose.ts` from a layer. Get what you need through the
  interfaces in `core/` that `compose.ts` wires.
- `update` is CPU only and returns `LayerActivity`. `encode` only records commands. A hidden layer is neither
  updated nor encoded.
- Every function, class and method has TSDoc with `@param`, `@returns` and `@throws`.
- Every UI string the layer exposes is an i18n key with `es` and `en` (see the `i18n-key` skill).
- Shaders are `.wgsl` files next to the adapter; the build validates them.
- Follow every frame-loop, upload-queue, zero-clear and idle invariant in `packages/engine/AGENTS.md`.
- Reserve auxiliary and stand-in resource bytes inside the owning VRAM class budget before computing tile slot counts, and touch owned resources each frame. Always test `init()` against a real `createRegistry(DEFAULT_VRAM_BUDGET_MB)`, never only an unbounded mock.
- Bind a dedicated `nearest` (`non-filtering`) sampler for 24-bit encoded data textures such as Terrain-RGB DEM; never sample encoded height or ID textures with `linear` filtering.
- Enable `cullMode: "back"` on closed and surface meshes and verify outward/upward triangle winding in unit tests. Use `uint16` index buffers with distance-selected mesh LODs, and skip redundant 2D/2.5D full-screen overdraw.
- Scale layer AABB height ranges by active tilt and exaggeration (`[0, 0]` in 2D) so frustum culling and SSE refinement stay accurate.

## Verify

1. `mise run typecheck`, `mise run lint`, `mise run boundaries`.
2. `mise run test` (contract and planner tests).
3. For a change that touches the frame path, run the `pl-run-perf-bench` skill before the pull request.
4. Update the layer row in `design.md` section 7 only through the change, never by hand outside it.
