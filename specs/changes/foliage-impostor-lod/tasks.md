# Tasks: foliage-impostor-lod

## Hito 0 — Spike (in progress)
- [x] Approve design: shared 2.048-layer pages, 128/256 px, upper hemisphere, trimesh AO, separate baker.
- [x] Correct contract: card-space normal with `Z >= 0`; alpha-weighted surface mips.
- [x] Extract one real species from CASC (`elwynntreecanopy01`, M2 `189927`, 53 triangles, 2 textures).
- [x] Bake 8×8 MRT: albedo+alpha and card-normal+depth+AO; edge dilation.
- [x] Generate alpha-weighted mips and write two KTX2 UASTC arrays (`pyktx`): 64 layers, 128 px, 8 mips,
      1,400,176 bytes each; `ktx validate` passes.
- [x] Export the same species mesh + combined 2×2 texture for the side-by-side comparison.
- [x] Dev page: mesh vs impostor, same camera/lighting; uses raw RGBA8 arrays for Hito 0, KTX2 loader deferred to
      Hito 2 (Three's KTX2Loader worker hangs in headless; the final loader is custom anyway).
- [x] Owner visual check at 64/128/256 px; no halos, no parity mismatch.

## Hito 1 — Contract + extraction (in progress)
- [x] Implement `importer/src/wowmap_import/foliage.py`: `TreeInstance` 28 B, `WTI1` header 64 B,
      species table 16 B, draw group 12 B; pack/parse with validation and 13 pytest round-trips.
- [x] Add the camera-relative float64 matrix helper for the viewer (`web/src/map/foliage-rtc.ts` + 5 tests).
- [x] Measure unique species across maps 0, 1, 2991: 4.403 M2, 785 vegetation paths, 666 alpha, 483 sane,
      **25 bakeable** with local textures.
- [x] `wowmap-import foliage` CLI: species collection, global indices/pages, per-ADT `.wti` tiles and
      `foliage/index.json` (tested with `--map-id 0 --limit 3`: 3 tree species, 34 tiles, 267 instances).
- [x] Foliage path classifier (`is_foliage_path`) so lamps/banners/crates with alpha textures are not treated as
      trees; tests cover the negative cases.
- [x] Promote the spike atlas baker into `impostor.py`; `--atlas` writes page KTX2 arrays. Test page 0:
      192 layers, 4 MB albedo + 4 MB surface, both `ktx validate` successful.

## Hito 2 — Loader KTX2
- [ ] `ktx-parse` + Khronos transcoders, BC7/ASTC/RGBA8 fallback; `TEXTURE_2D_ARRAY` upload.
- [ ] Page cache, progress, 204/missing behavior; Caddy MIME/cache.
- [ ] Unit tests for format mapping and mip/layer upload.

## Hito 3 — `foliage` layer
- [ ] Instanced impostors, 3-view blend, parallax, `gl_FragDepth`, unified lighting + SSS.
- [ ] Pixel-height LOD, hysteresis, blue-noise dithering; all instances resident.
- [ ] FPS and VRAM budget on the owner's 7900 XTX.

## Hito 4 — Hybrid 3D + shadows
- [ ] Instanced species meshes near; dither/fade against the impostor.
- [ ] Baked AO + contact shadows; real shadow map deferred.
- [ ] Remove foliage from `WMB2` after the owner approves; keep buildings.

## Hito 5 — Mass bake + close
- [ ] Bake maps 0, 1, 2991; page packing; budget report.
- [ ] Docs/specs, `mise run test/check`, Caddy, Docker baker profile.
- [ ] Owner validation and archive.
