# AGENTS.md - web

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: Bilingual (es/en) MapLibre GL JS + Svelte 5 map viewer and annotation UI

- **Stack**: Vite 8 / Svelte 5 / TypeScript / MapLibre GL JS
- **Entry point**: `web/src/main.ts`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Commands

<!-- AGENTIC-SETUP:AUTOGEN:commands START -->
| Action | Command |
|---|---|
| Develop | `pnpm --filter web dev` |
| Build | `pnpm --filter web build` |
| Type check | `pnpm --filter web check` |
<!-- AGENTIC-SETUP:AUTOGEN:commands END -->

## Read before

| Task | Fragment |
|---|---|
| MapLibre setup, flat CRS, DEM terrain, WebGL water/buildings, WMB2, Caddy tiles | `cookbooks/map-and-webgl.md` |
| Svelte 5 runes state, bilingual es/en i18n, review annotations, logging/OTel | `cookbooks/ui-i18n-annotations.md` |
| Writing or running Vitest unit tests, boundary mocks, fixtures | `cookbooks/testing.md` |

## File map

- `src/main.ts`, `src/App.svelte`, `src/log.ts`, `src/telemetry/tracing.ts` - boot (tracing first), shell, JSON logger, OTel fetch instrumentation
- `src/api/` - typed `fetch` clients (`client.ts`, `annotations.ts`, `types.ts`)
- `src/state/` - Svelte 5 runes stores (`map-view.svelte.ts`, `annotations.svelte.ts`, `map-style.ts`)
- `src/i18n/` - `i18n.svelte.ts` plus paired `es.json` and `en.json` catalogs
- `src/map/` - `world-map.ts`, pure geometry/grid/WMB2/timing modules, WebGL2 `water-layer.ts` & `buildings-layer.ts`, annotation & grid overlays
- `src/components/` - presentational Svelte 5 UI (`WorldMap`, `TopBar`, `AnnotationToolbar`, `AnnotationDrawer`, `BuildingsLoader`, `FpsBadge`)
- `vite.config.ts`, `Caddyfile` - dev/preview proxy, vendor chunks, git build defines, static tile serving

## Pitfalls

- Do not trace tile or static asset fetches in `src/telemetry/tracing.ts`; `traceparent` headers break immutable caching.
- Read initial map options via `untrack()` in `src/components/WorldMap.svelte` so locale or toggle changes do not rebuild MapLibre.
- Keep `TERRAIN_EXAGGERATION` (`0.55`) identical between `setTerrain()` and `createBuildingsLayer()`.
- Never hardcode visible UI strings; keep `es.json` (neutral Spanish, no voseo) and `en.json` in exact key and placeholder parity.

## Verification

<!-- AGENTIC-SETUP:AUTOGEN:test-mode START -->
Test runner: **Vitest** (`pnpm --filter web test`). Full commands, file-to-test map, mocking rules, and baseline capture live in `cookbooks/testing.md` (cross-cutting rules: `.claude/references/test-rules.md`).

Before pushing: run targeted tests, `pnpm --filter web check`, `pnpm --filter web build`, and `/pl-review-working-tree`.
<!-- AGENTIC-SETUP:AUTOGEN:test-mode END -->

## Lessons Learned

<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header START -->
Subproject-specific incidents. Format: see `.claude/references/lessons-learned-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header END -->

<!-- Add entries below this line. -->

### Tile pop-in on fast zoom out while water animation runs

- **Symptom**: Raster tiles briefly disappear or flash during rapid zoom-out gestures.
- **Root cause**: `water-layer.ts` incremented `terrainTileRevision` on every animation frame during zoom, invalidating cached terrain tiles while MapLibre faded and canceled pending parent tiles.
- **What to check**:
  - `src/map/water-layer.ts` skips `bumpTerrainRevision()` while `zooming` is true and bumps once on `zoomend`.
  - `src/map/world-map.ts` keeps `RASTER_FADE_MS = 0`, `fadeDuration: 0`, `maxTileCacheSize: 512`, and `cancelPendingTileRequestsWhileZooming: false`.
- **Reference**: commit `96aa8ad`

### Missing map tiles flooded browser logs with 404 errors

- **Symptom**: Empty ocean world `.webp` tiles and absent `/dem/*.png` tiles produced console 404 noise on every pan.
- **Root cause**: `Caddyfile` fell through to default `file_server` 404 responses for absent sparse tiles.
- **What to check**:
  - `Caddyfile` returns `204` for missing `*.webp` and `^/dem/.*\.png$` files under `/tiles/*`.
  - Non-sparse assets such as `liquids.png` still return `404` when absent.
- **Reference**: commit `9ad04cf`

## Code Path Parity

<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header START -->
Files inside this subproject that must stay in sync. Format: see `.claude/references/code-path-parity-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header END -->

<!-- Add parity rows below this line. -->

| Group | Files | What duplicates | Check | What breaks silently |
|---|---|---|---|---|
| Bilingual i18n catalogs | `web/src/i18n/en.json`, `web/src/i18n/es.json` | Every UI message key and `{name}` placeholder | `pnpm --filter web test test/i18n.test.ts` passes | Missing keys fail typecheck; mismatched `{name}` placeholders render raw `{name}` in one locale |
| Dev/prod API & tile routes | `web/vite.config.ts`, `web/Caddyfile` | `/api` and `/tiles` proxy/serve paths | Both files route `/api` to API `:3102` and serve `/tiles` | A new tile prefix works in Vite dev or Caddy prod only |
