# Spec delta: webgpu-architecture

Status: proposed. On completion each block is merged into `specs/capabilities/{capability}/spec.md` and this folder is deleted. Terms: MUST = required; MUST NOT = forbidden.

Format: one `# Capability:` block per affected capability. `(new)` marks a capability that does not exist yet (ADDED only). Each block has `## ADDED`, `## MODIFIED` and/or `## REMOVED`. MODIFIED and REMOVED name an existing `## ` section of the living spec.

Capabilities: `engineering-quality` (new), `map-renderer` (new), `map-ui` (new), `map-search` (new), `client-import` (modified), `import-observability` (modified). `review-annotations` is not changed.

# Capability: engineering-quality (new)

## ADDED

### Requirement: Modules and injection
- **E1.** Every engine subsystem is an interface in `core/`: `Clock`, `FrameLoop`, `Camera`, `Scheduler`, `UploadBudget`, `CpuBudget`, `WorkerPool`, `ResourceRegistry`, `TexturePool`, `BufferPool`, `TilePlanner`, `PickService`, `StatsSink`, `Logger`, `DeviceAdapter`, `Layer`.
- **E2.** Modules are created only in `compose.ts` (`createEngine`, `requestGpuDevice`). Dependencies arrive through constructor parameters.
- **E3.** No module reads a global, imports a singleton or uses a service locator. `hardwareConcurrency` is read once in `compose.ts`.
- **E4.** Layers import `core/` interfaces and pure modules only. A layer MUST NOT import another layer, the device adapter or `compose.ts`.
- **E5.** Pure modules import nothing from WebGPU, DOM, `navigator`, `performance`, `self` or `window`. Time is a parameter.
- **E6.** GPU calls appear only in adapter modules: `device/`, `resources/` (texture and buffer pools), `layers/*/adapter.ts`, `picking/`, `stats/gpu-timing.ts`.

### Requirement: Boundaries
- **B1.** `apps/web` imports `@wowmap/engine` and `@wowmap/api-client` through their package entry points only. No deep imports.
- **B2.** `packages/engine` MUST NOT import `apps/web`, Svelte, Tailwind, shadcn, i18n catalogs or `@wowmap/api-client`.
- **B3.** `packages/api-client` MUST NOT import `apps/web` or the engine.
- **B4.** Rust `wowread` and `bakers` MUST NOT use `std::fs`, `std::net`, `std::env`, `std::process` or `std::thread`. `clippy.toml` disallows them. A `cargo metadata` check fails when a pure crate depends outside its allow-list.
- **B5.** Rules B1 to B4 and E4 to E5 are checked by dependency-cruiser (cycles and layer rules) in `mise run check` and in CI, and by eslint-plugin-boundaries in the editor. Any violation fails the check.

### Requirement: Quality gates
- **Q1.** `tsc --noEmit` with `strict: true` for every package.
- **Q2.** ESLint flat config: typescript-eslint, `eslint-plugin-jsdoc` (TSDoc on every function, class and method: parameters, return value, thrown errors), `eslint-plugin-boundaries`.
- **Q3.** Every `.wgsl` file compiles at build (spike S4). A failure fails `mise run build` and `mise run check`.
- **Q4.** `cargo clippy --all-targets -- -D warnings` with the pedantic group, `cargo fmt --check`, `#![deny(missing_docs)]` in every crate.
- **Q5.** `scripts/bundle-size.mjs` reports gzip size per chunk and fails when the shell exceeds 150 KB (L4).

### Requirement: Tests
- **T1.** vitest unit tests for every pure module.
- **T2.** Contract tests per `Layer` against a fake device: lifecycle, hidden layers do not encode, `needsFrame` only when work is pending.
- **T3.** Headless WebGPU tests (Dawn-based `webgpu` package) for shaders and pipelines. When no adapter exists, the test is skipped and the skip reason is logged. A silent pass is forbidden.
- **T4.** Golden-file tests for every Rust parser and baker. Outputs are compared byte-for-byte or by checksum. Fixtures are synthetic and committed.
- **T5.** Game data is never committed. Real-data parity runs happen locally and only their summary goes to `validation.md`.
- **T6.** Playwright visual regression on the reference GPU for every visible surface. `mise run bench` for frame-path changes.
- **T7.** Coverage: at least 90% lines for pure TypeScript modules and for `wowread` and `bakers`. Below the threshold, `mise run test` fails.
- **T8.** A task is done only with its tests (T1 to T6) in the same change.

# Capability: map-renderer (new)

## ADDED

### Requirement: Scope
A WebGPU engine that draws the WoW Forever world grid (imagery, terrain, water, buildings, foliage, overlays, labels, icons) from local files. Package `packages/engine`, `@wowmap/engine`, TypeScript strict. Public API: `src/index.ts` only.

### Requirement: Public API
```ts
export interface EngineOptions {
  canvas: HTMLCanvasElement;
  assets: { baseUrl: string; version: number };     // version = importedAtMs
  clock?: { timeScale?: number; reducedMotion?: boolean };
  budgets?: Partial<FrameBudgets>;
  events?: (event: EngineEvent) => void;             // ready | device-lost | device-restored | budget-exceeded | error
}
export function requestGpuDevice(): Promise<GpuDeviceHandle>;   // may run before the canvas exists
export function createEngine(options: EngineOptions, device: GpuDeviceHandle): Promise<Engine>;

export interface Engine {
  readonly capabilities: GpuCapabilities;
  readonly camera: Camera;      // setState; flyTo(target, durationMs, easing): Promise<void>; tiltTo(pitchDeg, durationMs)
  readonly clock: EngineClock;  // pause(); resume(); setTimeScale(n); setReducedMotion(on)
  addLayer(layer: Layer): void;
  removeLayer(id: string): void;
  setLayerVisible(id: string, visible: boolean): void;
  pick(x: number, y: number): Promise<PickResult | null>;
  stats(): EngineStats;         // read-only snapshot
  requestFrame(): void;
  dispose(): void;
}

export interface Layer {
  readonly id: string;
  init(ctx: LayerContext): Promise<void>;
  update(frame: FrameInfo, budget: FrameBudgetView): LayerActivity;   // CPU only; { needsFrame, activeAnimation }
  encode(pass: LayerPassContext, frame: FrameInfo): void;             // records only; never blocks
  dispose(): void;
}
```
- **P1.** Every public type and function has TSDoc. Errors are typed objects with a `code`.
- **P2.** The engine emits no user-visible text. Log messages and error codes are English.

### Requirement: Device
- **D1.** Adapter: `powerPreference: "high-performance"`. Requested optional features: `timestamp-query`, `texture-compression-bc`, `texture-compression-astc`, `texture-compression-etc2`, `indirect-first-instance`. A missing optional feature is not an error.
- **D2.** `GpuCapabilities` reports adapter info, enabled features, the chosen compressed format, limits used, timestamp availability.
- **D3.** No `navigator.gpu` or no adapter: reject with `webgpu-unavailable`. No WebGL path exists.
- **D4.** On `device.lost`: request a new device, recreate every resource from `ResourceRegistry`, emit `device-lost` then `device-restored`. The page keeps running.
- **D5.** Uncaptured GPU errors are logged at `error` with the error scope and the resource name.
- **D6.** Compressed format order: BC, ASTC, ETC2. No compressed format: RGBA8 inside the VRAM budget, `warn` log, stats warning.

### Requirement: Camera
- **C1.** World: planar, in yards. Origin and orientation match the XYZ tile scheme of `/tiles/world` (cell `(wx, wy)`, y down). Extent `128 * 1600/3` = 68,266.67 yards.
- **C2.** Camera state (centre, zoom, bearing, pitch) is float64 on the CPU. Layers receive eye-relative (RTC) matrices computed in float64 and cast to float32 per layer. Float32 never holds world coordinates.
- **C3.** One camera with tilt factor `t` in [0, 1]. `t = 0` is effectively orthographic. `t > 0` is perspective. One perspective code path: the field of view shrinks as `t` approaches 0 and the distance scales so the screen scale at the target is constant.
- **C4.** Pitch 0 to 60 degrees. Rotation unbounded. Continuous zoom.
- **C5.** Zoom and pan limits are computed from the viewport and recomputed on resize.
- **C6.** Depth: reversed-Z, `depth32float`.
- **C7.** Input intents: pan, zoom about cursor, rotate, tilt. WASD: 650 px/s, 2.0x with Shift, normalised diagonals, `dt` clamped to 0.1 s.

### Requirement: Frame loop and budgets
- **F1.** Frame order: clock advance; camera intents; transitions and animations; `layer.update` per visible layer; drain worker results; uploads under budget; one command encoder; one submit; stats; schedule next frame.
- **F2.** Upload byte budget: 2 MiB per frame, shared by all layers. Every write above 64 KiB takes bytes from it. The first upload of a frame always runs.
- **F3.** CPU budget for uploads and decodes on the main thread: 4 ms per frame. Excess moves to the next frame.
- **F4.** Single write call: at most 1 MiB.
- **F5.** Requests are prioritised by camera distance (tiles: screen-space error). Requests for tiles that left the view are cancelled (`AbortController`; stale marks for worker jobs).
- **F6.** VRAM budget per class with LRU eviction. Classes: `imagery`, `dem`, `building-texture`, `foliage-page`, `instance-buffer`, `near-mesh`, `glyph-atlas`, `icon-atlas`, `id-buffer`. Starting values are set in phase A and tuned in phase C. A resource used by the current frame is never evicted.
- **F7.** Pass order: compute (foliage culling); opaque (terrain, imagery, buildings, foliage); shadows; transparent and surface (water, overlays, labels, icons); picking (only when a pick is pending).
- **F8.** A hidden layer costs no `update` and no `encode`.

### Requirement: Resources
- **M1.** Textures are allocated with exactly the mip levels they hold. Every allocated layer and level is written in full (`writeTexture` per subresource) before the first sample.
- **M2.** Buffer and texture writes are split at most 1 MiB per call.
- **M3.** `ResourceRegistry` stores descriptors (size, format, mips, class, URL, version). Adapters own GPU objects. After device loss, objects are recreated in dependency order: buffers, textures, bind groups, pipelines.

### Requirement: Workers
- **W1.** Pool size: `max(1, hardwareConcurrency - 1)`.
- **W2.** Job kinds: `ktx2` (fetch, Basis transcode to the chosen format), `webp` (fetch, `createImageBitmap`; fallback and export), `wmb2` (fetch, meshopt decode, parse), `wti1`, `wmsh`, `png-terrain` (fetch, RGBA8 for the DEM texture), `json` (fetch, version check).
- **W3.** Results are transferred (`ArrayBuffer`, `ImageBitmap`). `SharedArrayBuffer` only on paths measured under S7; it requires COOP and COEP.
- **W4.** The main thread never parses binary formats or transcodes textures.
- **W5.** Worker code calls the same pure decoders as the unit tests.

### Requirement: Tiles and terrain
- **T1.** Imagery: quadtree over `/tiles/world/{z}/{x}/{y}` (z0 to z8, 512 px, KTX2). Selection by screen-space error. Overzoom at most 2 levels. A finer tile replaces a coarser one only when ready.
- **T2.** Terrain: DEM `/tiles/dem/{z}/{x}/{y}.png` (z0 to z7). One shared grid mesh per LOD. The vertex shader decodes Terrain-RGB: `height = -10000 + (R*65536 + G*256 + B) * 0.1` yards. Scale by `TERRAIN_EXAGGERATION` (0.55, shared constant I5). Skirts hide LOD cracks.
- **T3.** Per-tile frustum culling. Tiles outside the view are released by the VRAM LRU.
- **T4.** Per-tile origin in float64; vertices are float32 offsets from the origin.

### Requirement: Layers
- **Y1. Terrain and imagery:** T1 to T4.
- **Y2. Water:** reads `/tiles/world/liquids.png` (R category, G/B flow) and `/tiles/world/coast.bin` (I7). Per-category shaders. The Maelstrom. Draped on the DEM surface.
- **Y3. Buildings:** `WMB2` v3 tiles per world cell; LOD tiers (continent silhouettes below zoom 5.5, per-ADT tiles, high detail); KTX2 textures in a `texture_2d_array` pool with one slot per batch texture; per-vertex colour fallback while a texture streams; sun azimuth 315 degrees.
- **Y4. Foliage:** `WTI1` instances stay resident. Per visible tile, a compute pass writes visible instances per species and LOD bucket plus indirect arguments. One `drawIndexedIndirect` per species and LOD bucket (granularity per spike S2). Impostor pages hold one species each (256 layers). Impostors: KTX2 page atlases, three-view blend, depth parallax, `gl_FragDepth`. Near meshes: `WMSH` with an atlas, drawn instanced, LRU. Without `indirect-first-instance`: `firstInstance` 0 and the instance base in a per-draw uniform. Multi-draw-indirect is not used.
- **Y5. Shadows:** contact discs drawn before impostors, blended. No shadow maps.
- **Y6. Overlays:** grid, routes, zones, annotations. Instanced quads with screen-space width. Polygons triangulated on the CPU. Vertex-shader DEM sampling; depth-tested against terrain.
- **Y7. Labels:** MSDF atlases built at build time (S3). WGSL: median of RGB, derivative-based edge. One draw per atlas batch. Glyph set: es and en, accents and ñ. Label planner (pure) decides visibility and collisions.
- **Y8. Icons:** KTX2 icon atlas; instances carry sprite index, hover, highlight and pulse phase.

### Requirement: Picking
- **K1.** Id buffer `r32uint`, rendered only when a pick is pending.
- **K2.** One-pixel read through a staging buffer with `mapAsync`. One frame of latency. The render loop never waits.

### Requirement: Stats and logs
- **O1.** `stats()` returns: FPS and frame time (average, p5, max over a window); CPU time per phase; GPU time per pass when `timestamp-query` exists; VRAM per class and total; upload bytes per frame and queue length per class; visible and drawn tiles and instances; draw calls; frames rendered and skipped; `firstImageryFrameMs`; longest main-thread task.
- **O2.** Loading-chunks overlay states: queued, fetching, uploading, ready, visible, error, evicted. On by default in every build (development and production) at every launch. Its on/off state is session-only: it is not restored from or written to storage.
- **O3.** Logs and traces are OpenTelemetry records with `trace_id`, `span_id`, level, event, duration and context. In development they export to the local OpenTelemetry Collector. The browser console is a dev mirror only (D28). Errors include stack and resource name. No secrets.
- **O4.** Requests to `/api/` carry `traceparent`. Asset requests do not.

### Requirement: Animation
- **A1. Clock.** One `EngineClock`: `now()` in seconds (scaled, pausable), `timeScale`, `reducedMotion` (from `prefers-reduced-motion`, overridable). Every animated value reads the clock. Layers never call `performance.now()` for animation.
- **A2. Reduced motion.** Camera transitions instant. Water one static frame. Wind and pulse off. Route dashes static. Transports at their position without motion. State shown by colour or outline.
- **A3. On-demand frames.** A frame is scheduled only while at least one holds: camera transition or inertia; an active animation (fade, tween, water with the layer visible, wind, pulse, moving transport); pending uploads; `needsFrame`; `requestFrame()`.
- **A4. Idle.** With none of A3, no `requestAnimationFrame` callback is scheduled and no command buffer is submitted.
- **A5. Water** is the only continuous animation in a static scene. The user can turn it off, which gives zero idle cost.
- **A6. Camera.** `flyTo` and `tiltTo` run on the clock with the `standard` and `emphasized` easings. Fly-to moves centre and zoom together on a smooth zoom-and-pan path (about 1.2 s between continents). User input cancels a transition. Pan and zoom inertia stop below a velocity threshold.
- **A7. Foliage.** Wind is computed in the vertex shader from world position and clock time. LOD and page fades: 250 ms, blue-noise dithered, active only while running.
- **A8. Transports.** Routes are arc-length sampled polylines in a storage buffer. Vehicle records (route, start, period, speed, phase) are evaluated in the vertex shader. Schedules are recomputed on the CPU only when they change.
- **A9. Pins.** Pulse phase per instance, evaluated on the GPU. Hover and selection tween one per-instance value over about 150 ms; only dirty ranges are uploaded.
- **A10. Future.** Skeletal animation: a bone buffer slot is reserved in the instance layout. Not built in this change.

### Requirement: Fast load
- **L1.** `@wowmap/engine` is a separate lazily imported chunk.
- **L2.** `requestGpuDevice()` starts at the same time as the UI boot, before the canvas mounts.
- **L3.** Lazy panels: options, annotations, search, debug and each dialog load on first open.
- **L4.** Shell JavaScript (shell chunk and its direct imports, excluding the engine): at most 150 KB gzip. The engine chunk is reported and budgeted separately.
- **L5.** Reference machine (RX 7900 XTX, viewport per `validation.md`), warm cache: first imagery frame under 1.5 s after navigation starts.
- **L6.** Fonts self-hosted, subset to es and en (Latin, Latin Extended), `font-display: swap`. No third-party request at load or at runtime.
- **L7.** `bundle-size` reports per-chunk gzip sizes and fails on L4.

# Capability: map-ui (new)

## ADDED

### Requirement: Shell
- **U1.** Svelte 5 SPA, built by Vite. No SSR, no SvelteKit.
- **U2.** The splash ("AZEROTH ATLAS", one golden progress bar) is HTML and CSS only. It is visible before the shell loads.
- **U3.** Without WebGPU: translated message with the supported browsers. No map created.
- **U4.** With no imported map: translated message to run `mise run import`.

### Requirement: Controls
- **U5.** Continent picker in the top bar, west to east with World in the centre: `Kalimdor · World · Zephras Isle · Eastern Kingdoms`. Picking flies to the continent in about 1.2 s. World flies back.
- **U6.** 2D and 2.5D toggle (pitch 0 and 52 degrees). Compass and zoom controls. WASD panning. Every UI camera change is animated; instant under reduced motion.
- **U7.** Options panel (lazy): Buildings, Trees, Grid, FPS, animated water, Development (loading-chunks overlay, stats), reduced-motion override.
- **U8.** Layer toggles call `setLayerVisible`. No reload.
- **U9.** Search (phase D): `map-search`, results cached per normalised query for the session. Mob card: spawns, drops without percentages, nearest spawn.
- **U10.** Review tools (phase D): pin, rect, polygon, arrow; the toolbar appears when the grid is on. Snapshot: the engine renders, and the UI composites the canvas with the overlay into one PNG, sent to `POST /api/annotations`.

### Requirement: State and boundary
- **U11.** UI state uses Svelte 5 runes.
- **U12.** The engine is driven by typed commands and observed through typed events. The UI reads `stats()` snapshots. The UI never mutates engine objects and never reads engine internals.
- **U13.** `EngineBridge` is the only module that imports `@wowmap/engine`.
- **U14.** Engine error codes map to translated messages.

### Requirement: URL state
- **U15.** The hash holds camera (centre, zoom, bearing, pitch), visible layers and the selected map. Opening a hash restores the view. Writes are throttled and use `replaceState`. A hash change never reloads the page.

### Requirement: i18n and styling
- **U16.** Every visible string is an i18n key with `es` and `en` in the same change. Catalogs match (test). Spanish is neutral, without voseo. The language is remembered.
- **U17.** Design tokens (colour, radius, spacing, motion) live in one layer used by Tailwind v4 `@theme`. Dark theme is the default.
- **U18.** Motion tokens: `--motion-duration-fast` 120 ms, `--motion-duration-base` 200 ms, `--motion-duration-slow` 320 ms, `--motion-ease-standard` `cubic-bezier(0.2, 0, 0, 1)`, `--motion-ease-emphasized` `cubic-bezier(0.3, 0, 0, 1)`.
- **U19.** One helper returns each transition duration from the tokens, and zero under reduced motion. The CSS `prefers-reduced-motion` media query is a second guard.
- **U20.** Panels and dialogs animate `transform` and `opacity` only. Toasts follow the same rule. Skeleton shimmer moves a pseudo-element with `transform`. Progress bars scale with `transform: scaleX()`.
- **U21.** No animation changes `top`, `left`, `width`, `height` or `margin`. Layout shift is zero.
- **U22.** shadcn-svelte components are copied into `apps/web/src/lib/components/ui`. They are not a runtime dependency.

### Requirement: Serving
- **V1.** Production: Caddy in Docker at `127.0.0.1:3100`. Serves `apps/web/dist`, `/tiles/*` (read-only volume) and proxies `/api/*` to port 3102.
- **V2.** HTTP/2 and HTTP/3. Brotli and Zstd for text and JSON. Hashed assets and versioned tiles: `Cache-Control: public, max-age=31536000, immutable`. `index.json`: `no-cache`. Missing tile assets: `204`.
- **V3.** Every response: `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
- **V4.** Development: Vite on the host with the same headers.
- **V5.** Every resource is same-origin (L6). A test checks the headers and that no request leaves the origin.

# Capability: map-search (new)

## ADDED

### Requirement: Endpoint and matching
- **S1.** `GET /api/search?q=&lang=es|en&limit=` (limit default 20, max 100).
- **S2.** Matching: `tsvector` with the `es` or `en` configuration; `pg_trgm` similarity for fuzzy matches; `unaccent` applied to stored text and the query. Results ranked by a weighted score.
- **S3.** Migration: `CREATE EXTENSION pg_trgm; CREATE EXTENSION unaccent;`, generated `tsvector` columns for names, GIN indexes on `tsvector`, GIN trigram indexes on unaccented names.

### Requirement: Client and cache
- **S4.** `@wowmap/api-client` exposes `search(query, lang, limit)` with typed results shared with the API DTOs.
- **S5.** Result cache per normalised query, session scope.

### Requirement: Tests
- **S6.** API unit tests with synthetic rows; Postgres integration test in the compose stack; client cache tests.

# Capability: client-import

## MODIFIED

### Requirement: Importer (current implementation: Python)
Replaces the Python-only description. On merge the heading becomes `## Importer`.
- **I1. Language.** The importer is Rust: `crates/wowread`, `crates/bakers`, `crates/cli`. Binary `wowmap-import`, same subcommands (`terrain`, `liquids`, `dem`, `buildings`, `foliage`, `foliage-repack`, `npcs`) and flags. Python stages are removed one by one, each after golden tests and real-data parity pass.
- **I2. Parallelism.** Every stage uses rayon and reports progress per stage from the coordinator.
- **I3. Read-only.** The install is opened read-only. A test asserts no write reaches the install path.
- **I8. Crate split.**
  - `wowread`: pure parsers. Input is bytes or `Read + Seek`. No file access.
  - `bakers`: pure transforms and encoders.
  - `cli`: file system, CASC storage adapter, wgpu impostor adapter, rayon, progress, logging.
- **I9. Impostor bake.** wgpu offscreen render in `cli`. Atlas layout from `bakers`. Output compared with the moderngl baseline (spike S8).

### Requirement: World pyramid (`/tiles/world/{z}/{x}/{y}.webp`)
Replaces the WebP imagery rule. On merge the heading becomes `## World pyramid (/tiles/world/{z}/{x}/{y}.ktx2)`.
- **I7 (imagery).** Imagery tiles are KTX2 (Basis UASTC, Zstd supercompression) at `/tiles/world/{z}/{x}/{y}.ktx2`. WebP remains for fallback and export.

### Requirement: Buildings (`/tiles/3d`)
- **I7 (buildings).** Building textures are KTX2 at `/tiles/3d/tex/{fdid}.ktx2`. `WMB2` v3: 16-byte header with version 3; batch table; vertex and index streams compressed with meshoptimizer; texture references.

## ADDED

### Requirement: Format compatibility and versions
- **I4. Output compatibility.**
  - Formats whose version did not change: byte-identical to the Python output for the same input.
  - Changed formats (`WMB2` v3, KTX2 textures): decoded-content comparison. Lossless data is pixel-exact or payload-exact after decode. Lossy data (UASTC, WebP) is within the error bound stated in the format's schema.
- **I5. Shared constants.** `TERRAIN_EXAGGERATION` and the building height compensation (`0.55`) live in one shared constants file, read by `bakers` and by the engine. A golden test fails when they differ.
- **I6. Format versions.** Every format has `specs/formats/{name}.md` with magic, version, layout and golden test. Readers reject unknown versions.
- **I7 (unchanged formats).** Terrain-RGB DEM PNG, liquids PNG, `WTI1`, `WMSH` v1, KTX2 foliage pages (one species per page, per-level Zstd, `foliage/pages-z/`) and `index.json` (with a version field) keep their current layout.

### Requirement: Coast field, glyph and icon atlases
- **I7 (new files).** Coast field `/tiles/world/coast.bin` (magic, version, width, height, distance bytes). MSDF glyph atlases and metrics. Icon atlas and index.

# Capability: import-observability

## MODIFIED

### Requirement: Log records
- **O5.** The Rust CLI uses `tracing` with `tracing-subscriber` (JSON) and `tracing-opentelemetry`.
- **O6.** Record keys: `timestamp`, `level`, `event`, `trace_id`, `span_id`, plus event fields. Event names and fields match the Python importer while it exists.
- **O8.** A golden test compares the key set of every record type with the Python output.
- **O9.** `--log-file` and `IMPORT_LOG_FILE` are accepted by the Rust CLI with the same meaning.

## ADDED

### Requirement: Progress events
- **O7.** Progress events: at most once per second per stage, emitted by the coordinator thread.
