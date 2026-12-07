# Spec delta: foliage-impostor-lod

Status: Hitos 0, 1, 2 and 3 delivered and verified; Hitos 4 and 5 pending.

## Capability: client-import

### Added

- **Instance tiles (`/tiles/foliage/{wx}_{wy}.wti`)** with a 64-byte `WTI1` header (version, ADT coordinates,
  f64 tile centre, instance count, species-table and draw-group offsets) and 28-byte `TreeInstance` records:
  `float32 rtc[3]`, `uint16 yaw`, `uint16 species`, `float32 scale`, `uint16 seed`, `uint8 flags`,
  `int8 lodBias`, `uint32 reserved`. RTC coordinates are relative to the tile centre in yards; the CPU keeps the
  centre in `float64`.
- **Species metadata (`/tiles/foliage/index.json`)** with global index, hash, FileDataID, path, page, `layerBase`,
  `viewsPerSide`, `tileSize`, triangle count, raw `extentYards` and the exact bake framing (`heightYards`,
  `radiusYards`, `centerZYards`, `halfExtentYards`). Per-species bundle directories were **not** built: the viewer
  only needs the index and the shared pages.
- **Page-packed atlases (`/tiles/foliage/pages/{page:04d}_{albedo,surface}.ktx2`):** `RGBA8` albedo+alpha and
  `RGBA8` card-space normal XY + linear depth + AO, baked at 8x8 views of 128 px and encoded as UASTC KTX2 arrays
  with 8 mips. A page holds up to 2.048 layers (32 species of 64 views); a 472-species bake needs 15 pages.
- **`wowmap-import foliage`** subcommand: `(--map-id N | --all) [--no-db] [--limit N] [--views N]
  [--tile-size N] [--max-layers N] [--atlas] [--atlas-backend NAME] [--no-atlas-bin] [--workers N]`. It scans the
  maps, collects
  and validates species, assigns global indices/pages, writes the `.wti` tiles and the index, and optionally bakes
  the pages.
- **Headless impostor baker** (`importer/src/wowmap_import/impostor.py`): moderngl standalone context (WGL on the
  host, EGL in a future Docker stage), two `RGBA8` MRT attachments plus depth, alpha test at 0.5, orthographic
  views over an octahedral grid, log2 edge dilation, alpha-weighted mip chains and `pyktx` UASTC encoding.
- **Ambient occlusion:** each unique vertex casts 12 cosine-weighted hemisphere rays with trimesh/embreex; the
  escaping fraction is baked into the surface alpha and the viewer attenuates the ambient and part of the direct
  light by it.
- **Normal convention:** each face normal is transformed into the view card basis, flipped so `nCard.z >= 0`, and
  stored as `nCard.xy * 0.5 + 0.5` in the RG channels; the shader reconstructs `nCard.z = sqrt(1 - x^2 - y^2)`.
- **Mip policy:** albedo mips are alpha-weighted (premultiplied); surface mips use the albedo alpha of the source
  level as the weight, renormalize the averaged card normal and average depth/AO linearly, so transparent texels
  never darken the silhouette mips.
- **Installed-variant resolution:** `CascStorage.read_fdid` prefers the installed locale/resolution variant and
  falls back to any variant present in the local `.idx`; the foliage census and the texture reads go through
  `locate_local_fdids`, the same path the building exporter uses. This turned the census from 25 to **483 of 483**
  bakeable species.
- **Observability:** the baker emits `foliage.census_progress`, `foliage.validate_progress`,
  `foliage.bake_progress` and `foliage.page_written`; species that cannot be baked are logged as
  `foliage.species_unbakeable` (`warning`). The `--log-file` sink is defined in the `import-log-viewer` change.

### Not delivered

- Per-species mesh bundles (`species/<hash>/`): not needed by the impostor path.
- Species with up to 16 textures are packed into a `ceil(sqrt(n))` atlas grid (1x1 to 4x4); more than 16 is a
  clear error. The earlier 2x2-only packer dropped 11 of 426 species.

## Capability: map-viewer

### Added

- **KTX2 array loader (`web/src/map/ktx2.ts`):** the official Basis Universal transcoder (vendored in
  `web/public/basis`, MIT) reads UASTC KTX2 arrays with `KTX2File`, transcodes each level/layer to BC7
  (`EXT_texture_compression_bptc`), ASTC 4x4 or plain RGBA8, reports `vramBytes` and `transcodeMs` on
  `Ktx2ArrayTexture`, and uploads `TEXTURE_2D_ARRAY` with `compressedTexImage3D`/`texImage3D` and all mips.
- **Blue-noise texture (`web/src/map/blue-noise.ts`):** tileable 64×64 toroidal void-and-cluster matrix
  (uniform 0..255 distribution stored as cached base64), uploaded once per WebGL2 context as an `R8`
  `TEXTURE_2D` with `NEAREST` filtering, `REPEAT` wrapping, and `UNPACK_ALIGNMENT = 1`.
- **`foliage` custom layer (`web/src/map/foliage-layer.ts`):** one instanced quad per tree, grouped by atlas page;
  per-instance RTC position, yaw, scale, `halfExtent`, `centerZ`, `layerBase`, views, seed, `heightYards`, and
  `lodBias` (12 floats / 48 bytes per instance).
  - **View selection:** octahedral hemisphere around **+Z (up)** (`x = u - v`, `y = -1 + u + v`,
    `z = 1 - |x| - |y|`), so the atlas centre is the top view and the border is the horizon. The earlier +Y
    convention was wrong and is fixed in the baker, the dev spike and the layer.
  - **Blending & dithering:** the three nearest views with barycentric weights; parallax shifts the UVs from the
    baked depth; the card normal is reconstructed and rotated by the instance yaw; `gl_FragDepth` matches the
    displaced point; lighting mirrors the buildings (sun, sky/ground ambient) with a cheap SSS term. Leaf
    screen-door alpha cutoff and LOD fading sample the shared 64×64 blue-noise texture on `TEXTURE2` via
    `texelFetch` (replacing `hash12`).
  - **Pixel-height LOD and hysteresis:** the vertex shader projects `a_height * a_scale` into viewport pixels
    (`u_viewport`) and evaluates `effectivePx = pixelHeight + a_lodBias - u_lodHysteresis`. Instances at or below
    `FOLIAGE_FAR_FADE_END_PX = 2.0` collapse outside clip space; `2.0..6.0 px` (`FOLIAGE_FAR_FADE_START_PX = 6.0`)
    fades via blue-noise discard. `updateLodHysteresisState` applies `±0.5 px` (`FOLIAGE_LOD_HYSTERESIS_PX = 1.0`)
    with a `0.01` zoom deadband. `FOLIAGE_NEAR_MESH_ENTER_PX = 64.0` and `FOLIAGE_NEAR_MESH_EXIT_PX = 56.0` define
    the Milestone 4 near-mesh cross-fade contract.
  - **Stats & diagnostics:** `FoliageLayerHandle.getStats()` and `window.__wowmapStats()` (`web/src/map/world-map.ts`)
    expose `pagesTotal/Ready/Loading/Error`, `vramBytes`, `transcodeMs`, `tilesTotal/Loaded/Visible`,
    `instancesTotal/Drawn`, `drawCalls`, LOD thresholds, and `active`.
  - **Data:** all `.wti` tiles and all pages load at startup (no popping). Tiles are culled by viewport cell,
    the layer draws at `FOLIAGE_MIN_ZOOM = 8` (the map caps zoom at 10) and honours the `Trees` toggle in the
    realistic style. The `WMB2` tree batches are disabled so nothing is drawn twice.
- **Delivery:** Caddy serves `.ktx2` as `image/ktx2`, `.wti` as `application/octet-stream` and `index.json` as JSON
  with `Cache-Control: no-cache`; tiles and pages are immutable and cache-busted with the index bake timestamp;
  missing foliage assets answer `204`.

### Pending

- Near 3D meshes with dither against the impostor, contact shadows, and removing foliage from `WMB2` (Milestone 4).
- Mass bake polish, documentation/archive, and owner final validation (Milestone 5).
- A 256 px hero tier for close-ups (provisional decision: not needed at 128 px until the near mesh exists).

## Scenario
- **Given** one extracted species and its two KTX2 page atlases, **when** the comparison page opens, **then** the
  mesh and the impostor show the same silhouette and colour from the same camera, with no alpha fringe.
- **Given** the 8x8 atlas, **when** the camera orbits, **then** the three-view blend changes continuously, the
  parallax shifts the interior, and the card normal lights consistently with the mesh.
- **Given** `/tiles/foliage/index.json` and its pages, **when** the owner zooms into a forest in 2.5D with the
  realistic style and `Trees` on, **then** every baked species renders with correct depth over the terrain and the
  toggle hides it without console errors.
