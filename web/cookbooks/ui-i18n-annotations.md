# UI state, i18n, annotations, and telemetry

Rules for Svelte 5 components, reactive stores, bilingual catalogs, review annotations, and browser telemetry in `src/`.

## Svelte 5 runes and component boundaries

- Hold shared reactive state in `.svelte.ts` classes using runes (`$state`, `$derived`, `$derived.by`):
  - `src/state/map-view.svelte.ts` (`MapViewState`): load status, view selection, `gridVisible`, `viewMode`, `mapStyle`, `buildingsVisible`, `treesVisible`, `fpsVisible`, and `effectiveTreesVisible` (`treesVisible && mapStyle === "realistic"`).
  - `src/state/annotations.svelte.ts` (`AnnotationsState`): annotation list, status filter, visibility, active drawing tool, draft, selection, saving/error states, and `AbortController`-guarded `load()`.
- Components are presentational and communicate upward via callback props (`$props()`). Never fetch API data inside `src/components/WorldMap.svelte`.
- In `src/components/WorldMap.svelte`, create the MapLibre instance once per `world` import inside `$effect`, reading initial labels and toggles through `untrack(() => ...)` so language or option switches do not destroy and rebuild the map. Push prop changes through dedicated imperative `$effect` blocks (`setGridVisible`, `setViewMode`, `setMapStyle`, `applyControlLabels`, etc.).
- Clean up map handles and abort in-flight fetches in `$effect` / `onMount` teardown callbacks (`src/App.svelte`).

## Bilingual i18n (`es` / `en`)

- No hardcoded visible UI strings in components or map controls. Use `t(key, params)` and `mapNameKey(id)` from `src/i18n/i18n.svelte.ts`.
- Keep `src/i18n/es.json` and `src/i18n/en.json` strictly aligned: identical keys, non-empty values, and identical `{name}` placeholders (enforced by TypeScript `Catalog` type and `test/i18n.test.ts`).
- Spanish copy must be neutral (no voseo: use `puedes`/`tienes`/`revisa`, never `podés`/`tenés`/`revisá`).
- Persist locale under `wowmap.locale` with `try/catch` around `localStorage` so private windows fall back to `navigator.language`.
- MapLibre reads control tooltips once at creation; call `applyControlLabels()` in `src/map/world-map.ts` whenever `i18n.locale` changes.

## Review annotations and snapshot capture

- Annotations activate only when grid mode is on (`src/App.svelte`): entering grid mode calls `annotations.ensureLoaded()`, leaving grid mode calls `annotations.resetInteraction()`.
- UI surfaces:
  - `src/components/AnnotationToolbar.svelte`: 4 drawing tools (`pin`, `rect`, `polygon`, `arrow`), visibility toggle, and status filter (`open`, `resolved`, `all`).
  - `src/components/AnnotationDrawer.svelte`: draft creation form, detail inspector, inline edit, status toggle, reply thread, and delete confirmation.
- Pure geometry and context live outside MapLibre:
  - `src/map/annotation-geometry.ts`: builds dual-coordinate GeoJSON and bbox (`lngLat` + `world` ADT grid) and resolves intersected maps, `0..15` ADT chunks, and z8 tiles (`resolveUnderneath`).
  - `src/map/annotation-context.ts`: assembles `underneath`, `camera`, `layers`, `build` (using `__APP_GIT_COMMIT__` and `__APP_GIT_BRANCH__` injected by `vite.config.ts`), and `client` viewport/DPR.
- `src/map/annotation-overlay.ts` draws saved shapes and draft previews on a 2D `<canvas>` decoupled from MapLibre via `AnnotationProjection`. Disable `instance.dragPan` during drag-drawing (`onDragStateChange`) and re-enable on end/cancel.
- `captureSnapshot()` in `src/map/world-map.ts` waits for `instance.once("render")` after `triggerRepaint()` (2500 ms timeout), renders the annotation overlay, and composites WebGL map + visible grid canvas + annotation canvas into a PNG `Blob`.

## Structured logging and OpenTelemetry tracing

- Call `initTracing()` first in `src/main.ts`, before mounting `src/App.svelte`, so the first `GET /api/maps` request carries a W3C `traceparent` header.
- `src/telemetry/tracing.ts` registers `W3CTraceContextPropagator` and `FetchInstrumentation` with `ignoreUrls: [/^(?!.*\/api\/)/]`. Never trace tile or static asset fetches, or extra headers will break immutable caching.
- Log exclusively via `src/log.ts` (`log.debug|info|warn|error`): emits single-line JSON with `level`, `time`, `service: "wowmap-web"`, constant `msg`, snake_case/structured fields (converting `Error` instances safely), and active `trace_id`/`span_id`. Never interpolate variables into `msg`.
