# Validation: foliage-impostor-lod

## Hito 0 scorecard (pending owner)
| # | Check | How | Result |
|---|-------|-----|--------|
| 1 | One real species is extracted and its mesh/texture render | Dev comparison page, left viewport | Pending |
| 2 | Impostor matches the mesh silhouette at 64/128/256 px | Orbit and zoom both viewports | Pending |
| 3 | Card-space normal lights consistently with the mesh | Rotate the camera and sun view | Pending |
| 4 | Three-view blending has no seams or popping | Orbit through octahedral cell edges | Pending |
| 5 | Parallax shifts interior detail without leaking outside the tile | Close-up orbit | Pending |
| 6 | Mips use albedo alpha for surface channels; no dark fringe | Shrink the impostor to a few pixels | Pending |
| 7 | KTX2 UASTC arrays decode and upload (BC7 or fallback) | Browser console + page stats | Pending |
| 8 | `mise run test`, `mise run check` and `mise run check-specs` pass | Terminal | Pending |

## Hito 0 technical acceptance
- Two KTX2 files: `albedo` (`RGBA8_SRGB`) and `surface` (`RGBA8_UNORM`), 64 layers, 128×128, 8 mip levels.
- `surface.rg` decodes a card-space normal with `z >= 0`; `surface.b` is linear depth `0..1`; `surface.a` is AO.
- Instance schema is 28 bytes and the `WTI1` header is 64 bytes (unit round-trip in Hito 1).
- No importer or web production behavior changes before the owner approves the spike.

## Hito 0 result (2026-12-05)
- Species: `world/azeroth/elwynn/passivedoodads/trees/elwynntreecanopy01.m2`, M2 `189927`, 53 triangles,
  two M2 textures combined into a 512×512 2×2 atlas.
- KTX2: 64 layers × 128×128 × 8 mips, UASTC; `ktx validate` successful for both files; 1,400,176 bytes each.
- WebGL2 reports `EXT_texture_compression_bptc` on the owner's RX 7900 XTX.
- Dev harness: `web/spike/impostor.html` (Vite dev server) renders the mesh and impostor side by side. It uses
  raw RGBA8 arrays for Hito 0; the KTX2/BC7 loader is the Hito 2 deliverable.
- Preview: mesh and impostor silhouettes match; the impostor is slightly softer at 128 px, as expected.

## Hito 1 progress (2026-12-05, corrected 2026-12-06)
- `WTI1` contract implemented in `importer/src/wowmap_import/foliage.py`; 13 pytest round-trip/validation tests.
- Camera-relative float64 matrix helper in `web/src/map/foliage-rtc.ts`; 5 vitest cases.
- Species census (path-filtered): 4.403 unique M2, 785 vegetation paths, 666 alpha, 483 sane foliage,
  **483 bakeable**. The earlier count of 25 was a resolver bug: `read_fdid` picked the preferred (enUS) locale
  variant, which is not installed under the esMX client, and failed instead of falling back to the installed
  variant. `CascStorage.read_fdid` now prefers the installed variant and `_alpha_textures_available` resolves
  textures in one batch with `locate_local_fdids`, the same path the building exporter always used.
- Budget decision: 128 px base for 483 species (~1.4 GB with mips, 16 pages of 2,048 layers). A 64 px far tier
  only makes sense above ~1,000 species.
- Foliage extraction/CLI: `wowmap-import foliage` writes species metadata, global pages and per-ADT `.wti`
  tiles. Test run `--map-id 0 --no-db --limit 3`: 3 tree species, 34 tiles, 267 instances, 10.732 bytes;
  index and tiles decode with `parse_wti_tile`.
- Path classifier added after the first test selected lamps: `is_foliage_path` rejects lamp/banner/crate paths
  even when their textures have alpha; the 3-species run now selects Elwynn trees.
- Atlas baker promoted to `impostor.py`; `--atlas` wrote page 0 with 192 layers, 4.0 MB albedo + 4.0 MB
  surface KTX2; both pass `ktx validate`.
- Octahedral convention fixed: the hemisphere axis is **+Z** (up). The spike encoded it around +Y, which put a
  side view at the atlas centre and left northern azimuths uncovered; `hemi_decode`, the spike page and the
  viewer now agree (`centre = top view`, `border = horizon`).
- `foliage/index.json` now stores the exact bake framing per species (`heightYards`, `radiusYards`,
  `centerZYards`, `halfExtentYards`) so the viewer card matches what was rendered.
- Full map 0 bake: 12 tree/bush species, 72 `.wti` tiles, 1,455 instances; page 0 has 768 layers, 16 MB per
  atlas (32.4 MB total). Copied to the `wowmap-tiles` volume; Caddy serves `.ktx2` (`image/ktx2`), `.wti`
  (`application/octet-stream`) and `index.json`, with 204 for missing assets.
- Pending: KTX2/BC7 loader + `foliage` layer in the viewer; full maps 1/2991 bake.

## Notes
- The spike may run natively on the owner's GPU (`moderngl` WGL) for speed; the production baker uses the separate
  Linux EGL/Mesa service.
- Imported client data and spike artifacts stay local (`web/public/spike/` is ignored); nothing is committed.

## Hito 2/3 progress (2026-12-06)
- `web/src/map/ktx2.ts` transcodes UASTC KTX2 arrays with the official Basis Universal wasm (vendored under
  `web/public/basis`, MIT) to BC7/ASTC, with a plain RGBA8 fallback; uploads `TEXTURE_2D_ARRAY` with mips.
  Verified in headless Edge on the owner's 7900 XTX: `EXT_texture_compression_bptc` present, page 0 (192 layers,
  8 levels) transcoded and uploaded without errors.
- `web/src/map/foliage-layer.ts` draws instanced impostors with a Z-up octahedral 3-view blend, parallax from the
  baked depth, `gl_FragDepth` and the buildings' lighting/SSS. The WMB2 tree batches are disabled so nothing is
  duplicated; the Trees toggle drives the new layer (realistic style only).
- `foliage/index.json` species now store `heightYards`, `radiusYards`, `centerZYards` and `halfExtentYards` so the
  billboard matches the baked framing; tiles/pages are cache-busted with the foliage bake timestamp and
  `/foliage/index.json` is served `no-cache`.
- Unit tests: `web/test/foliage-format.test.ts` covers `WTI1`, species ranges, URLs and index validation;
  `importer/tests/test_impostor.py` covers the Z-up hemisphere and card basis; `test_storage.py` covers the
  installed-variant fallback.

### Open risks
- 11 of 483 species are dropped by mesh validation (more than four textures per model); they will be missing
  trees until the atlas packer supports eight textures or those species are split.
- The path classifier still accepts logs and carts as foliage (they are small and harmless, but they consume
  layers and instances).
- The surface channel still carries AO = 1; contact AO is a Hito 3/4 deliverable.

## Final 16x16 bake (2026-12-06)
- **426/426 species** baked; 54 pages (109,056 layers), 853 `.wti` tiles, 111,794 instances, 4.4 GB of KTX2 pages.
- 5 worker processes: 32.8 min total, including the census and per-vertex AO (trimesh/embreex).
- Viewer loads all 54 pages in ~70 s; headless Edge at ~144 FPS (1500x950); pages use ~4.4 GB of VRAM (BC7 + mips).
- The 16-texture `ceil(sqrt(n))` atlas grid recovered the 11 species the 2x2 packer dropped.
- The log viewer shows done/total, percentage and average rate; the misleading ETA was removed.

## Hito 3 validation (2026-12-07)
- **Environment:** AMD Radeon RX 7900 XTX (`ANGLE Direct3D11`, `EXT_texture_compression_bptc` active), headless Edge
  at `1500×950` against production Caddy (`http://127.0.0.1:3100`), 2.5D view mode + Realistic style, Eastern
  Kingdoms / Elwynn area.
- **Asset & memory budget (`window.__wowmapStats().foliage`):**
  - Pages: `54/54` ready (`0` errors), `853/853` `.wti` tiles loaded, `111,794` total instances.
  - VRAM: `4.44 GiB` (`4,770,545,664 B`) exact across transcoded BC7 + mip levels.
  - Transcode time: `39.74 s` (`39,744.7 ms`) accumulated across all 54 albedo + surface pages.
- **Frame-time benchmark (5 s `requestAnimationFrame` with active panning):**
  - **Near zoom (~9.5–10, 720 frames):** `144.0 FPS` avg (`p5 142.86 FPS`, `min 140.85 FPS`, `6.94 ms` avg frame time);
    `8` visible tiles, `172` instances drawn, `11` draw calls (`16` tiles / `1,344` instances / `61` draw calls at
    initial zoom-in step).
  - **Far zoom (~8.5, 699 frames):** `139.8 FPS` avg (`p5 142.86 FPS`, `min 6.55 FPS`, `7.15 ms` avg frame time);
    `18` visible tiles, `2,480` instances drawn, `74` draw calls.
- **Checks:** `mise run check` (`0` errors, `0` warnings), `pnpm --filter web test` (21 files, 171 tests passed), and
  `pnpm --filter web build` all pass.

## Hito 4 validation (2026-12-07)
- **Near-mesh export (`wowmap-import foliage --all --no-db --meshes-only --workers 5`):**
  - Exported **426/426** species in `71.4 s` (`71,385.8 ms`) into `foliage/species/{0..425}.{wmesh,webp}` without
    altering the 54 KTX2 pages or 853 `.wti` tiles; `foliage/index.json` updated to `hasMeshes: true`.
  - Disk footprint: `426` `.wmesh` (`9,869,404 B` / `9.41 MiB`) + `426` `.webp` (`24,127,208 B` / `23.01 MiB`) =
    `33,996,612 B` (`32.42 MiB`).
- **Live hybrid benchmark (`http://127.0.0.1:3100`, AMD Radeon RX 7900 XTX, `ANGLE Direct3D11`, `BPTC`, Edge `1500×950`):**
  - 2.5D + Realistic over Eastern Kingdoms / Elwynn Forest (zoom 10, 5 s / 720 frames with panning):
    - `avgFps`: `144.0 FPS` (`avgMs`: `6.94 ms`, `p5Fps`: `142.86 FPS`, `minFps`: `140.85 FPS`).
    - `window.__wowmapStats().foliage`: `pagesReady: 54/54`, `vramBytes: 4,770,545,664 B` (`4.44 GiB`),
      `transcodeMs: 39,676.8 ms`, `meshesReady: 49` (`meshesLoading: 0`, `meshesError: 0`),
      `meshVramBytes: 60,636,470 B` (`57.83 MiB`), `tilesVisible: 16/853`, `instancesDrawn: 2,327`,
      `drawCalls: 66`, `meshInstancesDrawn: 1,813`, `meshDrawCalls: 44`, `shadowDrawCalls: 66`.
  - Network & console: `0` HTTP >= 400 errors, `0` console/WebGL errors.
- **Checks:** `uv run --project importer pytest importer/tests` (283 passed), `pnpm --filter web test` (22 files,
  175 passed), `mise run check` (0 errors, 0 warnings), `pnpm --filter web build`, and `mise run check-specs` all pass.
