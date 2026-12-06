# Handoff: wow-map (2026-11-29)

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

## Foliage impostor LOD (2026-12-05)

Branch `feat/foliage-impostor-lod` (local, not pushed). SDD change:
`specs/changes/foliage-impostor-lod/`. Research: `.me/research/foliage-impostor-lod/`.

Commits:
- `a333b00` — `feat(foliage): add Hito 0 octahedral impostor spike`
- `926eb13` — `feat(foliage): add WTI1 contract, RTC helper and species census`

### Hito 0 — spike (approved by the owner, "Ta weno")
- Species: `world/azeroth/elwynn/passivedoodads/trees/elwynntreecanopy01.m2`, M2 `189927`, 53 triangles,
  two M2 textures packed into a 512×512 2×2 atlas.
- Bake: 8×8 upper-hemisphere octahedral views, 64 layers, 128 px, 8 mips; albedo+alpha and
  card-space normal (`z >= 0`) + linear depth + AO in two RGBA8 KTX2 UASTC arrays (1,400,176 bytes each).
- Surface mips are weighted by albedo alpha; `ktx validate` passes both files.
- Dev comparison page: `http://127.0.0.1:5173/spike/impostor.html` (mesh left, impostor right, orbit + parallax).
  Run it with `pnpm --filter web dev`.
- The page uses raw `albedo.bin`/`surface.bin` RGBA8 arrays for Hito 0. Three's `KTX2Loader` worker hangs in
  headless (and sometimes in dev), so the real KTX2/BC7 loader is the Hito 2 deliverable (custom `ktx-parse` +
  Khronos transcoder, no Three).
- Generated artifacts live in `web/public/spike/` (ignored, client-derived). `three` is a **devDependency** used
  only by the spike page.

Reproduce the bake (Windows host, real GPU via moderngl WGL):

```powershell
$env:LIBKTX_LIB_DIR = "C:\Users\TitoS\AppData\Local\Temp\opencode\ktx\bin"
uv run --project importer --with moderngl --with pyktx --with trimesh `
  python .me/research/foliage-impostor-lod/scripts/bake_spike.py --fdid 189927
```

KTX-Software 4.4.2 was installed silently to
`C:\Users\TitoS\AppData\Local\Temp\opencode\ktx`; `pyktx` needs `LIBKTX_LIB_DIR` pointing at its `bin`.
The production baker will get KTX/Mesa in a separate Docker stage; the host setup is for the spike only.

### Hito 1 — contract and census (partial)
- `importer/src/wowmap_import/foliage.py`: `TreeInstance` 28 B, `WTI1` header 64 B, species table 16 B,
  draw group 12 B, pack/parse/validation. 13 tests in `importer/tests/test_foliage.py`.
- `web/src/map/foliage-rtc.ts`: float64 camera-relative matrix helper; 5 tests.
- Species census (`scripts/count_species.py`, `scripts/census_foliage.py`), read-only:

  | Metric | Value |
  |---|---:|
  | Unique M2 FileDataIDs (maps 0, 1, 2991) | 4,403 |
  | Vegetation paths (`is_foliage_path`) | 785 |
  | With alpha textures | 666 |
  | Sane foliage geometry | 483 |
  | **Bakeable with local alpha texture** | **25** |

  The gap is remote-only textures in the local CASC (logged as `buildings.m2_unreadable`). Without the path
  classifier the count is 190, but those include lamps/banners/crates; the classifier is mandatory. Budget
  decision: 128 px base for 25 species (~67 MB with mips, one 2,048-layer page); add a 64 px far tier only if the
  bakeable count approaches ~500 after downloading the missing textures.

- **Hito 1b (done):** `wowmap-import foliage` collects species, assigns global indices/pages and writes
  `/tiles/foliage/{wx}_{wy}.wti` + `foliage/index.json`. `--atlas` promotes the spike baker into
  `importer/src/wowmap_import/impostor.py` and writes page KTX2 arrays. Test run on map 0 with `--limit 3
  --atlas`: 3 Elwynn tree species, 34 tiles, 267 instances; page 0 has 192 layers, 4 MB albedo + 4 MB surface,
  both `ktx validate` successful. Full tree-only census: 25 bakeable species world-wide.
- **Full map 0 bake:** 12 tree/bush species, 72 `.wti` tiles, 1,455 instances; page 0 has 768 layers,
  16.0 MB albedo + 16.0 MB surface; `foliage/` is 32.4 MB and lives in the `wowmap-tiles` volume. Caddy now
  serves `.ktx2` as `image/ktx2`, `.wti` as `application/octet-stream`, `index.json` as JSON, and answers 204 for
  missing foliage assets (verified at `127.0.0.1:3100/tiles/foliage/...`).

### Pending (next slices)
1. **Hito 1c:** run the full 25-species atlas bake for map 0 (or all maps), cache the bakeable species list,
   and verify coverage/visual quality in the real viewer.
2. **Hito 2:** custom KTX2 array loader (`ktx-parse` + Khronos UASTC→BC7/ASTC/RGBA8), Caddy MIME/cache.
3. **Hito 3:** `foliage` MapLibre layer (instancing, 3-view blend, parallax, `gl_FragDepth`, LOD + blue noise).
4. **Hito 4:** near 3D meshes + dither + contact shadows; remove foliage from `WMB2`.
5. **Hito 5:** mass bake (0, 1, 2991), budgets, docs, archive.

### Bake state
`docker compose --profile import run --rm --build importer buildings --all` finished on 2026-12-05:
1,011 tiles, 2.5 GB, 5,634 textures. Kalimdor 570 tiles / 1.16 GB, Zephras 30 / 60 MB, the rest Eastern
Kingdoms. Many M2s were skipped because their textures are missing from the local CASC; no fatal errors.

