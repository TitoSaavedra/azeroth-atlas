# Spec delta: foliage-impostor-lod

## Capability: client-import

### Added
- **Species bundles (`/tiles/foliage/species/<hash>/`)** with `meta.json`, mesh LOD files and a reference to a
  shared atlas page. `species/<hash>/meta.json` stores bounds, pivot, height, radius, `viewsPerSide`, `layerCount`,
  `tileSize`, `page`, `layerBase`, `alphaClamp`, depth range, LOD thresholds, SSS/wind parameters, mesh list and
  bake metadata.
- **Instance tiles (`/tiles/foliage/{wx}_{wy}.wti`)** with a 64-byte `WTI1` header (version, ADT coordinates,
  f64 tile centre, instance count, species table and draw-group offsets) and 28-byte `TreeInstance` records:
  `float32 rtc[3]`, `uint16 yaw`, `uint16 species`, `float32 scale`, `uint16 seed`, `uint8 flags`, `int8 lodBias`,
  `uint32 reserved`. RTC coordinates are relative to the tile centre; the CPU keeps the centre in `float64`.
- **Page-packed atlases** (`/tiles/foliage/pages/{page}_{albedo,surface}.ktx2`): `RGBA8_SRGB` albedo+alpha and
  `RGBA8_UNORM` card-space normal XY + linear depth + AO. KTX2 is UASTC 4×4 with mips; page size is capped by
  `MAX_ARRAY_TEXTURE_LAYERS` (2.048 layers by default, 32 species of 8×8 views).
- **Headless impostor baker:** moderngl EGL/WGL standalone context, two RGBA8 MRT attachments plus depth, alpha
  test, orthographic views on the upper-hemisphere octahedral grid, edge dilation, alpha-weighted mips, per-vertex
  AO from trimesh/embreex rays, and KTX2 encoding through libktx (pyktx) or the KTX CLI.
- **Normal convention:** the baker transforms each face normal into the view card basis, flips it so
  `nCard.z >= 0`, and stores `nCard.xy * 0.5 + 0.5` in the RG channels. The shader reconstructs
  `nCard.z = sqrt(1 - x² - y²)` and rotates it back with the same per-frame card basis. Object-space normals are
  no longer part of the contract.
- **Mip policy:** albedo mips are alpha-weighted (premultiplied); surface mips use the albedo alpha of the source
  level as the weight, renormalize the averaged card normal, and average depth/AO linearly. Transparent texels
  never darken or bias the silhouette mips.

## Capability: map-viewer

### Added
- **KTX2 array loader:** parse UASTC KTX2 with `ktx-parse`, transcode to BC7 (`EXT_texture_compression_bptc`),
  ASTC 4×4 (`WEBGL_compressed_texture_astc`) or RGBA8 (Khronos UASTC decoder) and upload with
  `compressedTexImage3D`/`texImage3D` to `TEXTURE_2D_ARRAY`. Missing pages are a silent no-op.
- **`foliage` custom layer:** instanced quads, per-instance card basis and object-space view direction, 8×8/12×12
  octahedral view selection, three-view barycentric weights, `textureGrad` sampling, depth parallax, unified
  sun/ambient lighting plus cheap SSS, `gl_FragDepth` of the reconstructed surface point, and pixel-height LOD
  thresholds with hysteresis and blue-noise dithering. Instance buffers stay resident; meshes are drawn only near.
- **Hito 0 comparison harness:** a dev-only page that loads one species' mesh and KTX2 atlases and renders them
  side by side with the same camera and lighting.

### Modified
- `Caddyfile` serves `.ktx2` as `image/ktx2` and `.wti` as `application/octet-stream` with immutable caching, and
  answers 204 for missing foliage assets.
- `web/Caddyfile`/`docker-compose.yml`/`importer/Dockerfile` gain a separate baker profile; the normal importer
  does not require EGL/Mesa/KTX.

## Scenario
- **Given** one extracted species and its two KTX2 page atlases, **when** the comparison page opens, **then** the
  mesh and the impostor show the same silhouette and colour from the same camera, with no alpha fringe.
- **Given** the 8×8 atlas, **when** the camera orbits, **then** the three-view blend changes continuously, the
  parallax shifts the interior, and the card normal lights consistently with the mesh.
- **Given** the atlas mips, **when** the impostor shrinks on screen, **then** the silhouette stays clean and the
  surface channels do not bleed from transparent texels.
