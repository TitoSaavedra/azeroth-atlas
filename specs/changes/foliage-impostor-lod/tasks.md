# Tasks: foliage-impostor-lod

## Hito 0 - Spike (done)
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

## Hito 1 - Contract + extraction (done)
- [x] Implement `importer/src/wowmap_import/foliage.py`: `TreeInstance` 28 B, `WTI1` header 64 B,
      species table 16 B, draw group 12 B; pack/parse with validation and 13 pytest round-trips.
- [x] Measure unique species across maps 0, 1, 2991: 4.403 M2, 785 vegetation paths, 666 alpha, 483 sane,
      **483 bakeable**: the earlier count of 25 was a resolver bug (preferred locale variant not installed), fixed in
      CascStorage.read_fdid with a fallback to any installed variant.
- [x] `wowmap-import foliage` CLI: species collection, global indices/pages, per-ADT `.wti` tiles and
      `foliage/index.json` (tested with `--map-id 0 --limit 3`: 3 tree species, 34 tiles, 267 instances).
- [x] Foliage path classifier (`is_foliage_path`) so lamps/banners/crates with alpha textures are not treated as
      trees; tests cover the negative cases.
- [x] Promote the spike atlas baker into `impostor.py`; `--atlas` writes page KTX2 arrays. Test page 0:
      192 layers, 4 MB albedo + 4 MB surface, both `ktx validate` successful.

## Hito 2 - Loader KTX2 (done)
- [x] Official Basis Universal transcoder (`web/public/basis`, MIT) with UASTC → BC7/ASTC; `TEXTURE_2D_ARRAY`
      upload in `web/src/map/ktx2.ts`. BC7 confirmed on the owner's 7900 XTX (`EXT_texture_compression_bptc`).
- [x] Page loading with progress; cache-busted URLs from the foliage index timestamp and `no-cache` for
      `index.json`; `204` for missing assets.
- [x] Types checked by `pnpm --filter web check`; the format/URL/index parser has vitest coverage.

## Hito 3 - `foliage` layer (done)
- [x] Instanced impostors, 3-view blend, parallax, `gl_FragDepth`, lighting + SSS, exact bake framing
      (`centerZ`/`halfExtent`) and Z-up octahedral views.
- [x] Screen-door alpha dithering; per-vertex AO baked into the surface alpha (12 rays, trimesh/embreex).
- [x] Pixel-height LOD and hysteresis (`2–6 px` fade/cull, `1 px` directional hysteresis with `0.01` zoom deadband,
      64×64 toroidal blue-noise texture, per-instance `lodBias` and `heightYards`).
- [x] FPS and VRAM budget on the owner's 7900 XTX (`144.0 / 139.8 FPS` at `1500×950`, `4.44 GiB` BC7+mips VRAM).

## Hito 4 — Hybrid 3D + shadows (done; WMB2 disk re-bake pending owner visual approval)
- [x] Instanced species meshes near (`WMSH` v1 + WebP atlas, LRU 96 cache, `u_meshReadyTex` LUT, 56–64 px
      complementary blue-noise cross-fade against the impostor).
- [x] Baked AO + contact shadows (instanced blended ground discs before impostors; real shadow map deferred).
- [x] Remove foliage from `WMB2` in `buildings.py` while keeping non-foliage alpha props clean; re-baking the
      1,011 `.wmb` tiles on disk awaits owner visual approval (`treesVisible: false` active meanwhile).

## Hito 5 — Mass bake + close
- [ ] Bake maps 0, 1, 2991; page packing; budget report.
- [ ] Docs/specs, `mise run test/check`, Caddy, Docker baker profile.
- [ ] Owner validation and archive.
