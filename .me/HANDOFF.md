# Handoff: wow-map (2026-12-06)

Read `AGENTS.md` and `specs/` first. Talk to the owner in Spanish; everything in the repo is in English.
**Never read `.me/sessions/`.**

## What it is
A local, standalone "Google Maps of WoW Forever": Docker with db (PostGIS, port 5433), api (Hono, 3102) and web
(Caddy + Svelte + MapLibre GL, **http://127.0.0.1:3100**). The importer reads the client read-only through our own
`wowread`. Commands: `mise run up | import | test | check | check-specs`.

## Where we are
- `main`: the archived walking-skeleton change (the Eastern Kingdoms terrain, unit tests).
- **Branch `feat/world-layout`** (not merged, not pushed): the change `specs/changes/world-layout/`.
  - Done: Kalimdor and the Eastern Kingdoms on one 128 × 128 ADT world grid, `/tiles/world/{z}/{x}/{y}.webp`
    (z0 to z7), continent picker with `flyTo`, MH2O liquid parsing, transparent water in the tiles, and an animated
    water shader layer (`web/src/map/water-layer.ts`). The import ran: 736 + 988 tiles, 0 errors.
  - **Fixed (1ab7d07):** the "only water" bug. The MapLibre worker is loaded with `setWorkerUrl`, and the pan limit is
    inset from the antimeridian, because a span of about 360° pinned the centre to lng 180. The first view fits the
    continents. A headless screenshot confirmed land over the animated sea. Next: the owner reviews it in the browser.
  - History of that bug: the owner only saw water, no land.
    - Already fixed: the water layer now uses its own VAO and covers the whole viewport (commit 1f59bba).
    - Still pending, and the likely root cause: `/assets/maplibre-gl-worker.mjs` returns 404 in the built web image,
      so the MapLibre worker never loads and no raster tile renders. Fix: `setWorkerUrl` with a Vite `?url` import.
      Also make the initial camera fit the imported continents, not the whole world square.
    - A coder subagent was working on both. Check `git log` on `feat/world-layout` to see if it finished, and if not,
      do it.
  - After the fix: `docker compose up -d --build --wait web`, ask the owner to reload with Ctrl+F5, and review
    against `specs/changes/world-layout/validation.md`. Then archive the change (see the `sdd` skill, validate mode),
    merge it into `main` and fold its spec-delta into `specs/capabilities/`.

## Update 2026-12-04
The next session starts from `.me/NEXT_PROMPT.md`: clean the Zephras coasts and stop the 404 tile requests
(diagnosis in `.me/research/coast-edges/findings.md`), then review annotations on the map (the owner draws and
comments, agents read them as JSON from the API), then the 3D prototype.

## Next (owner's order)
1. Get the map showing, then the owner reviews the animations and both continents.
2. The 3D prototype on the Eastern Kingdoms (roadmap Phase 1b): one MapLibre map that tilts, with a DEM baked from the
   ADT heights on a flat CRS. See `.me/research/3d-technique/findings.md`.
3. A documentation change: TSDoc and docstrings on every function, `eslint-plugin-jsdoc`, ruff D + pydoclint,
   pyright, and TypeDoc/pdoc through `mise run docs` (the rule is already in `AGENTS.md`).
4. Backlog: exact liquid types from `LiquidType.db2` (1338, 1339 and 1340 are unverified), per-liquid animations,
   a high-definition ground bake, Zephras Isle (map 2991).

## Owner preferences
- Smooth, animated, Google-Maps-like. Honest data labels.
- Coders: Haiku `coder` subagents, while the main agent plans and reviews.
- First slices: build checks only; unit tests come after the owner tries them.
- Research goes in `.me/research/<topic>/`.
- No PO reports in this repo.
- Commits are local only, never pushed unless the owner asks.

## Gotchas
- The `.idx` buckets and the headerless archive entries are explained in `.me/research/*/findings.md`.
- Never use `git commit -a` while a subagent is editing the repo: commit explicit paths only.
- The session export hook (`Stop` / `SubagentStop`) is in `~/.claude/settings.json`. Deny rules for `.me/sessions` are
  there too, but they weren't confirmed working yet.


## Foliage impostor LOD (branch `feat/foliage-impostor-lod`, local, not pushed)

SDD change: `specs/changes/foliage-impostor-lod/`. Research: `.me/research/foliage-impostor-lod/`.

Commits:
- `a333b00` spike (Hito 0)
- `926eb13` `WTI1` contract, RTC helper, species census
- `93170bd` Hito 0/1 status docs
- `b3ac3f9` `.wti` extraction + `foliage/index.json`
- `98fe032` KTX2 page baker + corrected census
- `3d3095e` Caddy + full map 0 bake
- `839f0ef` impostor layer + BC7 KTX2 loader (Hito 2/3)
- `6bdffe2` up to 16 textures per species (sqrt grid atlas)
- `0856a5a` census cache by client build
- `871c786` per-vertex ambient occlusion (trimesh/embreex)
- `3620c94` parallel validation and page baking (`--workers`)
- `07d971e` log viewer ETA fix; `9454c9f` final 426-species AO bake published

### Status by milestone
- **Hito 0 (done, owner approved "Ta weno")**: `world/azeroth/elwynn/passivedoodads/trees/elwynntreecanopy01.m2`
  (M2 `189927`, 53 triangles), 8x8 views, 128 px, 8 mips, albedo+alpha and card-space normal+depth+AO, UASTC KTX2.
- **Hito 1 (done)**: `TreeInstance` 28 B, `WTI1` header 64 B, species table 16 B, group 12 B; pack/parse with
  validation (13 pytest). `wowmap-import foliage` (species, pages, per-ADT `.wti`, `index.json`). Atlas baker in
  `impostor.py`.
- **Hito 2 (done)**: `web/src/map/ktx2.ts` loads UASTC KTX2 arrays with the official Basis Universal wasm
  (`web/public/basis`, MIT) and uploads `TEXTURE_2D_ARRAY` as BC7/ASTC, RGBA8 fallback. BC7 verified on the
  owner's 7900 XTX (`EXT_texture_compression_bptc`).
- **Hito 3 (in progress)**: `web/src/map/foliage-layer.ts` draws every instance (no popping): instanced quads,
  Z-up octahedral 3-view blend, parallax from the baked depth, `gl_FragDepth`, buildings-compatible lighting + SSS
  and screen-door alpha dithering. The baker writes per-vertex AO (trimesh/embreex) into the surface alpha and the
  layer applies it. Pending: pixel-height LOD/hysteresis, FPS/VRAM budget.
- **Hito 4/5 (pending)**: near 3D meshes + contact shadows, remove foliage from `WMB2`, Docker baker, archive.

### Critical census bug (fixed 2026-12-06)
The earlier census said only **25** bakeable species. The cause was not missing data: `CascStorage.read_fdid`
resolved each FileDataID to the preferred locale variant (enUS) and raised when that variant was not installed,
even though the esMX client had another valid variant. The building exporter always used `locate_local_fdids`, so
`buildings --all` worked. `read_fdid` now prefers the installed variant and falls back to any variant present in
the local `.idx`; `_alpha_textures_available` resolves textures in one batch. The census is now **483 of 483**
sane foliage species. The client is complete for foliage; no CDN is needed (owner: "nada de CDN").

### Octahedral convention (fixed 2026-12-06)
The spike encoded the hemisphere around **+Y**; the atlas centre was a side view and northern azimuths were
uncovered. The convention is now **+Z (up)**: `x = u - v`, `y = -1 + u + v`, `z = 1 - |x| - |y|`; centre = top
view, border = horizon. `hemi_decode`, `web/spike/impostor.ts` and the layer agree. Verified with ASCII
silhouettes of the baked layers (centre layer = round canopy).

### Contract additions
`foliage/index.json` species now carry `heightYards`, `radiusYards`, `centerZYards`, `halfExtentYards` (the exact
bake framing), so the viewer card matches the imager. Tiles/pages use the foliage index `importedAtMs` for cache
busting; `/foliage/index.json` is served `no-cache` (Caddy).

### Viewer notes
- Layer id `foliage`, added after buildings; the WMB2 tree batches are disabled (`treesVisible: false`) to avoid
  duplicates. The "Trees" toggle now controls the new layer (only in the realistic style).
- `FOLIAGE_MIN_ZOOM = 8`: the map clamps zoom to 10, so a higher threshold hid the layer.
- Dev-only `window.__wowmap` handle (`import.meta.env.DEV`) for headless checks.
- Headless verification (Edge + Playwright, D3D11): page 0 of a 3-species bake transcoded to BC7 (192 layers,
  8 mips) and impostors render with correct depth over the 3D terrain.

### Final bake (2026-12-06)
`uv run --project importer --with moderngl --with pyktx --with trimesh --with embreex wowmap-import foliage
--all --no-db --views 16 --atlas --no-atlas-bin --workers 5 --log-file .me/logs/foliage-final.log`
wrote to `C:\Users\TitoS\AppData\Local\Temp\opencode\foliage-final` and then to the `wowmap-tiles` volume:
- **426 of 426 species** (the 16-texture grid recovered the 11 that the old 2x2 packer dropped; no species failed).
- 16x16 views, 256 layers/species, **54 pages** (53 x 2048 + 512), **853** `.wti` tiles, **111,794** instances,
  3.36 MB of `.wti`; pages are **4.4 GB** (108 KTX2 files).
- **32.8 min** wall clock with 5 workers, including the census and AO (the sequential path was ~60 min).
- Per-vertex AO is baked into the surface alpha (12 rays/vertex, trimesh + embreex).
- Viewer: all 54 pages transcode and upload in ~70 s; headless Edge (D3D11) runs at ~144 FPS at 1500x950 with the
  scene loaded. VRAM for the atlas pages is ~4.4 GB (BC7, mips included).
- The log viewer no longer shows an ETA: it shows done/total, the percentage and the average rate per minute.

Census cache: `CACHE_DIR/foliage/species-<build>.json`, merged per run; a repeat 16x16 run skips the M2 parsing.

### Pending roadmap (owner order)
1. Finish the 3-map bake, publish it and validate Elwynn/Duskwood visually in the real map.
2. Hito 3: pixel-height LOD + hysteresis + blue-noise dithering; FPS/VRAM budget; real AO in the surface channel
   (the bake still writes AO=1); review the path classifier (logs and carts pass as foliage) and decide whether a
   256 px hero tier is needed.
3. Hito 4: instanced near meshes with dither against the impostor, contact shadows, stop baking trees into `WMB2`
   and regenerate the 1,011 building tiles (or filter them in the viewer).
4. Hito 5: Docker baker stage (EGL/Mesa + KTX), cache the bakeable-species list, specs/capabilities, archive the
   change, remove `three` (spike only) and `foliage-rtc.ts` if it stays unused.

### Gotchas
- `pyktx` needs `LIBKTX_LIB_DIR` pointing at `C:\Users\TitoS\AppData\Local\Temp\opencode\ktx\bin`.
- `uv run` occasionally fails with "Failed to update Windows PE resources"; retry.
- The KTX2 rows are stored top-down; the layer flips V when sampling (`uv.y = 1 - uv.y`).
- The atlas is 8x8 views at 128 px; each layer index is `layerBase + iy * views + ix`.

## Import log viewer (2026-12-06)

The owner asked to follow imports outside the console (full logs, phase % and search). It is a standalone
developer tool, not part of the app.

- Importer: `--log-file PATH` (or `IMPORT_LOG_FILE`) appends the same JSONL records as stdout to a file. New
  progress events: `foliage.census_progress`, `foliage.validate_progress`, `foliage.bake_progress`,
  `foliage.page_written` (plus the existing `foliage.species_unbakeable` warnings).
- Viewer: `tools/log-viewer/` (Node built-ins, vanilla HTML/CSS/ES modules), shipped as the `logs` Docker service
  (host fallback: `node tools/log-viewer/server.mjs`).
  - `mise run logs:viewer` -> http://127.0.0.1:5175 (reads `.me/logs`, `--dir`/`--port` available).
  - UI: file picker, follow/pause, level filter, live filter or whole-file search on Enter (`/regex/i`), progress
    panel (phase, %, ETA, elapsed, pages, bytes, step timings, summary), full record list with expandable JSON and
    a command bar (`:file`, `:level`, `:follow`, `:search`, `:clear`, `:stats`, `:help`).
  - CLI: `node tools/log-viewer/cli.mjs files|tail|search|progress`; `mise run logs:search -- <pattern>`.
- Docker: the importer service mounts `./.me/logs` at `/logs` and sets `IMPORT_LOG_FILE=/logs/import.log`.
- Logs live in `.me/logs/` (gitignored). `.me/logs/foliage-full.log` is a snapshot of the running bake used to
  verify the viewer (474 lines, 416/472 = 88.1 % at the time of the snapshot).
- Tests: `importer/tests/test_telemetry.py` (file sink) and `node --test tools/log-viewer/test/shared.test.mjs`
  (parsing, level normalization, matcher, progress tracker).
- SDD: `specs/changes/import-log-viewer/` (proposal, spec-delta, tasks, validation) and the new capability
  `specs/capabilities/import-observability/spec.md`; `client-import` and `map-viewer` were updated in place.
