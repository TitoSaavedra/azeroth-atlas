# Change: foliage-impostor-lod

> Partly archived 2026-12-08: the viewer parts (the `foliage` custom layer, the KTX2 array loader, the LOD chain, the comparison harness and the `web/` spike page) were web-only and are abandoned with the MapLibre/WebGL2 frontend (tag `archive/webgl-renderer`). The importer parts (species extraction, `WTI1` instance tiles, impostor MRT bake, KTX2 page packing and the baker stage) remain valid.

## Why
The current `WMB2` bake merges every M2 into per-ADT meshes: 2.220 WMOs and 207.882 M2 placements, 1.011 `.wmb`
tiles and 5.634 textures (2,5 GB in `/tiles/3d`). Trees alone add enormous triangle counts, texture fetches and
popping, and the 2.5D map stops reading as a map.

The owner approved a hybrid foliage system: lightweight per-tile instances, deduplicated species bundles, an
upper-hemisphere octahedral impostor for distance and the real mesh only near the camera. Instances stay resident
so no tree is ever streamed in or out; only representations and texture pages are budgeted.

The owner also corrected the design before implementation: the impostor normal is stored in **card/view space**
with `Z >= 0` (not object space), and the surface mips are weighted by the albedo alpha mask.

## What changes
- **Data contract:** 28-byte `TreeInstance` with float32 RTC coordinates, `WTI1` tile headers, a global species
  index and page-packed `TEXTURE_2D_ARRAY` atlases.
- **Species bake:** one bundle per M2 FileDataID with mesh LODs, a 2.048-layer page reference and metadata.
- **Impostor atlas:** 8×8 views (12×12 hero) baked headless with moderngl MRT (albedo+alpha, card-space
  normal + depth + AO), edge dilation and alpha-weighted mips, encoded as two KTX2 UASTC arrays.
- **Viewer:** a `foliage` custom layer with instancing, three-view barycentric blending, depth parallax,
  `textureGrad`, unified lighting + cheap SSS, `gl_FragDepth`, and pixel-height LOD with hysteresis + blue-noise
  dithering.
- **Compatibility:** the existing `buildings` layer and `WMB2` files stay untouched until the hybrid path is
  validated; the spike runs beside them.
- **Infrastructure:** a separate `baker` Docker stage/service with EGL/Mesa and KTX-Software, and a web spike
  page that compares one real species mesh against its impostor.

## Scope of this change (Hito 0 first)
Hito 0 is a one-species spike: extract a real M2, bake 8×8 MRT atlases, write two KTX2 arrays with card-space
normals and alpha-weighted surface mips, and render the mesh and impostor side by side in a dev page. No mass
bake and no removal of the current WMB foliage until the owner approves the look.

## Affected capabilities
- `client-import` (modified): species extraction, instance tiles, impostor MRT bake, KTX2 page packing.
- `map-viewer` (modified): KTX2 array loader, `foliage` layer, LOD chain and comparison harness.

## Out of scope
- Removing `WMB2` foliage or changing the current buildings shader.
- Full-octahedron (street-view) atlases; the contract carries `viewLayout` for a future full sphere.
- Real shadow maps; Hito 0/Hito 3 use baked AO plus contact shadows.
- Re-baking WMO buildings or terrain.
