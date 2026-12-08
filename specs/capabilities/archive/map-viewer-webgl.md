> Archived 2026-12-08: describes the MapLibre GL JS / WebGL2 renderer preserved in tag `archive/webgl-renderer`. Not current truth.

# Capability: map-viewer

> LIVING truth: keep this current. Changes arrive as `specs/changes/<name>/spec-delta.md` and are merged here when
> the change is archived. This file always describes what the system does *now*.

## Purpose
Show the imported maps in the browser as a smooth, Google-Maps-like Terrain view, served entirely from local Docker.

## Requirements
- `http://127.0.0.1:3100` (Caddy) serves:
  - the web app;
  - `/tiles/*` from the tile volume, read-only: under `/tiles/*`, Caddy answers HTTP **204 No Content** for missing
    `*.webp` tiles and missing `/tiles/dem/*.png` files (so MapLibre treats open-sea raster and `raster-dem` tiles as
    empty/transparent or loaded at `0` elevation without 404 console or network errors), while existing `.webp` tiles
    (including `/tiles/3d/tex/*.webp`) return `200` with `Content-Type: image/webp` and existing `/tiles/dem/*.png` tiles
    return `200` with `Content-Type: image/png`, `/tiles/3d/*.wmb` returns `Content-Type: application/octet-stream`,
    all with `Cache-Control: public, max-age=31536000, immutable`. `/tiles/3d/index.json` is served with
    `Content-Type: application/json` (returning `404` when absent so the viewer treats unbaked buildings as a clean
    no-op), and `/tiles/world/liquids.png` continues returning `404` when absent;
  - `/api/*`, proxied to the API on 3102.
- The API applies the SQL migrations at startup and exposes:
  - `GET /api/health`, which reports the database status (503 when the DB is down);
  - `GET /api/maps`, which returns `{ world, maps }`:
    - `world` has the world size (128 ADTs), the zoom range (0 to 8), the tile size (512 px) and `importedAt`, the newest
      import of any map (null when nothing was imported);
    - `maps` lists the imported maps with their zoom range, tile size, ADT bounds, import time, and `worldX` / `worldY`
      (null for a map imported before the world layout).
- The Terrain view uses MapLibre GL (WebGL):
  - **Flat planar projection (`addProjection("wow:world", ...)`):** the MapLibre map uses a registered flat planar CRS
    (`"wow:world"`) with `tileMatrixSet: { origin: [0, WORLD_EXTENT_YARDS], extentAtZoom0: WORLD_EXTENT_YARDS }`
    (`WORLD_EXTENT_YARDS = 128 * (1600 / 3)`), converting between `world-geometry.ts` `[lng, lat]` coordinates and
    planar world yard coordinates `[0, WORLD_EXTENT_YARDS]`. This eliminates Web Mercator's `1 / cos(lat)` vertical
    stretch across latitudes, scales terrain displacement with `TERRAIN_EXAGGERATION = 0.55` for balanced cartographic
    2.5D relief, and preserves all tile URLs, camera framing bounds, and `EPSG:4326` coordinates.
  - The map shows the whole world pyramid (`/tiles/world/{z}/{x}/{y}.webp?v=<importedAt>`) as one 512 px raster source
    in the XYZ scheme, from `minZoom`/`maxZoom` (`0..8`) with 2 overzoom levels, so a re-import is never served stale.
  - **DEM relief & hillshade layers:**
    - The style defines two `raster-dem` sources (`dem-terrain` and `dem-hillshade`) pointing to
      `/tiles/dem/{z}/{x}/{y}.png?v=<importedAtMs>` (`encoding: "mapbox"`, `tileSize: 512`, `scheme: "xyz"`,
      `minzoom: 0`, `maxzoom: Math.min(world.maxZoom, 7)` = `7`, `bounds` matching the world) so MapLibre 6.18 renders
      hillshade and 3D terrain without source-sharing quality warnings and overzooms `z7` DEM at `z8` instead of
      requesting missing `dem/8/*` tiles.
    - A `hillshade` layer sits above `"world"` raster tiles with subtle shadow-only cartographic shading
      (`hillshade-exaggeration: 0.14`, `hillshade-shadow-color: "rgba(10, 16, 26, 0.32)"`, transparent
      `hillshade-highlight-color` and `hillshade-accent-color`) so hand-painted/Full-HD textures with baked `MCNR`
      shading are never washed out by grey/white overlays in 2D or 2.5D.
    - **Always-on 2.5D terrain & buildings (`world-map.ts`):** on map style load, the viewer always activates 2.5D
      terrain (`map.setTerrain({ source: "dem-terrain", exaggeration: TERRAIN_EXAGGERATION })`,
      `TERRAIN_EXAGGERATION = 0.55`) and 3D buildings (`buildings.setActive(true)`) immediately regardless of initial
      camera pitch (2D software-rendering fallback is deferred to future hardware-acceleration detection).
  - Minimum zoom (`minZoom`) and pan limits (`maxBounds`) are computed dynamically from the browser viewport width and
    height (`W × H`), and recalculated on `resize`.
  - On load and when picking `World`, both continents are horizontally centred filling the viewport, without allowing
    the user to zoom out or pan into large expanses of empty sea above, below, or on the sides (leaving only a small sea
    margin around the continents).
  - Continent framing ignores outlying remote islands (such as GM Island) so the real continental landmass is centred.
  - Wheel zoom is continuous and smooth.
  - **Camera pitch, `2D / 2.5D` mode & WASD navigation:**
    - Rotation and pitch are enabled (`maxPitch: 60` / `MAX_PITCH_DEG = 60`, `pitchWithRotate: true`, `touchPitch: true`,
      and `NavigationControl({ showZoom: true, showCompass: true, visualizePitch: true })`).
    - **TopBar `2D / 2.5D` toggle:** a localized (`es`/`en`) button in `TopBar.svelte` switches smoothly via `easeTo`
      (instant when `prefers-reduced-motion` is set) between `2D` (`pitch: 0, bearing: 0`) and `2.5D` (`pitch: 52`)
      without disabling terrain or 3D buildings, and `getCameraState()` reports `mode: "3d"` whenever terrain is
      active.
    - **WASD keyboard panning (`web/src/map/wasd-controls.ts` + `world-map.ts`):** holding `W`/`A`/`S`/`D` pans the
      map smoothly via `requestAnimationFrame` (`panBy`) at `650` CSS px/s (`DEFAULT_WASD_SPEED_PX_PER_SEC = 650`),
      normalizing diagonal movement by `1 / sqrt(2)`, clamping frame `dt` to `0.1` s (`MAX_WASD_DT_SECONDS = 0.1`), and
      applying a `2.0×` speed boost (`WASD_BOOST_MULTIPLIER = 2.0`) while `Shift` is held. Keystrokes inside editable
      elements (`INPUT`, `TEXTAREA`, `SELECT`, or `contentEditable`) are ignored, and held keys clear on `blur` or
      `visibilitychange`.
  - **TopBar `Buildings` toggle & i18n (`web/src/components/TopBar.svelte`, `web/src/i18n/`):**
    - A localized (`es`/`en`) `Buildings` (`Edificios` / `Buildings`) visibility toggle in `TopBar.svelte` is enabled by
      default and always visible in the top bar, with matching i18n keys verified by the existing catalog-parity test.
  - **Native WebGL2 3D buildings layer (`web/src/map/buildings-layer.ts` + `buildings-format.ts` + `world-map.ts`):**
    - Registers a MapLibre `CustomLayerInterface` (`id: "buildings"`, `type: "custom"`, `renderingMode: "3d"`, zero
      `three.js` dependency) positioned cleanly in the 3D scene pass.
    - Lazily fetches `/tiles/3d/index.json?v=<importedAtMs>` once; if the response is `404` or empty, remains a silent
      no-op with zero console errors.
    - Streams visible `WMB2` `.wmb` meshes for world ADTs intersecting the current viewport at all zoom levels
      (`BUILDINGS_MIN_ZOOM = 0`) whenever `buildingsVisible === true` and 2.5D terrain is active, maintaining a bounded
      LRU GPU `WebGLBuffer` cache (default capacity `1024`, deleting GPU buffers on LRU eviction and inside `onRemove`).
    - **Textured batches & per-vertex color fallback:** renders each `WMB2` batch bound to its decoded
      `/tiles/3d/tex/{fdid}.webp?v=<importedAtMs>` WebGL2 texture (`REPEAT` wrap, mipmapped trilinear + anisotropic
      filtering when available) or falls back to per-vertex material/liquid RGB while textures stream or when
      `texture_fdid === 0` (such as `MLIQ` city liquids and untextured fallbacks).
    - Texture downloads are decoded off the render path and queued (at most 32 decoded textures wait, which pauses
      further fetches). Each texture and each building mesh upload asks the shared GPU upload allowance first (see the
      foliage layer above); refused uploads stay queued and resume on the next frame.
    - **Depth-shared projection:** vertex shader transforms `(x_norm, y_norm, (z_yards * u_exaggeration) / WORLD_EXTENT_YARDS, 1.0)`
      via MapLibre 6.18's `defaultProjectionData.mainMatrix`, sharing the exact terrain depth buffer with `DEPTH_TEST`,
      `depthMask(true)`, and `CULL_FACE` enabled so mountains and hillsides properly occlude behind-ridge structures.
    - **Architectural maquette lighting:** fragment shader combines directional sunlight aligned with the `315°`
      hillshade azimuth and a warm hemisphere ambient term over textured diffuse RGB or per-vertex material RGB.
    - **Animated `MLIQ` city liquids (`buildings-layer.ts`):** untextured `MLIQ` city water, lava, and slime batches
      apply procedural animated shading driven by `u_time` (with `reducedMotion` honoured to freeze at a static frame).
  - The style uses no external resource, so the app works fully offline.
- **Continent picker & animated camera:**
  - The continent picker sits in the top bar in west-to-east geographical order with `World` in the centre:
    `Kalimdor · World · Zephras Isle · Eastern Kingdoms` (`Kalimdor · Mundo · Isla Zephras · Reinos del Este` in `es`,
    with i18n labels including `maps.2991`).
  - Picking an individual continent (`Kalimdor`, `Zephras Isle`, or `Eastern Kingdoms`) flies the camera smoothly (about
    1.2 s, eased) to centre that exact landmass on screen at a zoom level that frames it cleanly without being blocked
    by horizontal pan limits (`maxBounds`).
  - Picking `World` flies the camera smoothly back out to show both continents centred together.
  - Every camera change from the UI is animated, and the animations honor `prefers-reduced-motion` (instant moves when
    it is set).
- **Optional world coordinate grid:** an ON/OFF toggle button in the top bar (off by default) controls a `0..128` ADT
  coordinate grid overlay rendered without external assets or fonts:
  - zoom-adaptive grid step of `8`, `4`, or `1` ADTs;
  - **Terrain-following subdivision (`web/src/map/grid-overlay.ts`):** when `pitch > 0` and terrain is active, visible
    `0..sizeAdt` grid lines are subdivided along segments (e.g. every `1` ADT) before calling `map.project(...)` so grid
    lines follow terrain relief instead of cutting chords beneath mountains;
  - `X` and `Y` axis labels along the grid;
  - live cursor coordinate readout showing the world cell and, when over a continent, the continent-local ADT
    coordinates (resolving terrain-raycasted `event.lngLat` in 2.5D).
- **Loading-chunks debug overlay (Options menu › Development, off by default, persisted):** outlines every building
  chunk (4x4 ADT, or per-ADT tile) and foliage `.wti` tile in the viewport, coloured by state (`web/src/map/chunk-debug.ts`,
  `chunk-debug-overlay.ts`): queued grey, fetching amber, uploading blue, ready green, visible (drawn last frame) bright
  green, error red, evicted purple dashed (atlas pages only). A foliage tile takes the worst state of its atlas pages;
  a parsed tile still waiting for its GPU upload is queued.
  Building outlines are 3 px and foliage 1.5 px so both read when they overlap. A counter box at the bottom-left shows the
  counts per state, the foliage page VRAM against its budget and the downloads in flight. It samples every 250 ms only
  while on, and adds nothing to the map while off. No labels, because the map style has no glyphs. Continent-level LOD 0
  silhouettes (below zoom 5.5) have no bounds and are not outlined.
- **Regression policy:** every visual or positioning bug reported using grid coordinates must be fixed together with an
  automated regression test.
- **Animated liquids & coastal bathymetry:**
  - A WebGL custom layer draws a procedural liquid shader over the whole viewport, below the tiles, so the sea and
    inland liquids fill the view at every zoom, pan and rotation. The shader maps each pixel back to world coordinates,
    so patterns stay anchored to the world, and samples in world-cell units, so they look the same at every zoom with
    no seams between tiles.
  - **Per-category liquid & river-flow mask (`u_liquid_type`):** loads `/tiles/world/liquids.png?v=<importedAtMs>`
    (`2048 × 2048` RGB) into a second `RGBA8` WebGL2 texture (`TEXTURE1`, `NEAREST` filtering so discrete category codes
    and flow vectors never blend, `1 × 1` ocean fallback `[0, 128, 128, 255]` while loading or on load failure) and
    dispatches 7 distinct rotated-FBM shaders by category (`R`) plus directional river flow (`G/B`):
    - **Ocean (`cat < 0.08`, code `0`):** combines official `LiquidType.db2` ID `1250` bathymetry (`#48AAB0` -> `#336D7C`
      -> abyss), crossed directional ocean swells, animated breaking surf waves and `#B3DBC6` shoreline foam on all
      beaches (never overwritten by river currents), and The Maelstrom vortex.
    - **Still lake (`cat < 0.25`, code `42`):** inland calm waters using the official `LiquidType.db2` ID `1240` lake
      palette (`#5FB7D4` -> `#71B2DC` -> `#9BBFEC`) with slow in-place oscillating breeze ripples and subtle glints,
      without directional drift.
    - **River (`cat < 0.42`, code `85`):** freshwater (`#5FB7D4` -> `#9BBFEC`) advected strictly along the downhill
      `MH2O` flow vector `(G, B)` toward the sea, with directional current threads and white foam streaks.
    - **Swamp / muddy water (`cat < 0.58`, code `128`):** slow murky flow using the `LiquidType.db2` palette (`#5A6638`
      deep -> `#8A995C` greenish -> `#A68B55` muddy/sandy) with subtle highlights.
    - **Magma / lava (`cat < 0.75`, code `170`):** viscous slow domain-warped flow (`u_time * 0.08`) with dark basalt
      crust, glowing red-orange veins (`#FF3A00`) and pulsing golden cores.
    - **Fel / slime (`cat < 0.92`, code `212`):** toxic dark-green base blended with neon fel green (`#26D000`) and soft
      luminescent bubbles.
    - **Tar / Tar Pits (`cat >= 0.92`, code `255`):** very slow thick flow (`#0D0F16`) with dark blue-grey viscous folds
      and faint slow bubble glints.
  - **Coastal bathymetry & animated shore foam:** derives a `256 × 256` coastal distance field (two-pass Chamfer
    distance transform in `coast-distance.ts`, uploaded as an `R8` WebGL2 texture `u_coast_dist` with a deep-ocean
    fallback while loading or on load failure) from the `z0` world tile's alpha channel (`LAND_ALPHA_THRESHOLD = 96`,
    `COAST_MAX_DISTANCE_PX = 28`).
    - Transitions water depth progressively using the official `LiquidType.db2` ID `1250` (`Ocean`) palette (`#B3DBC6`
      shoreline foam, `#48AAB0` shallows, `#336D7C` shelf/deep ocean) from crystal turquoise shallows through coastal
      shelf to deep ocean (`shallows -> shelf -> abyss`, never black), subtly modulated by underwater relief noise.
    - Renders animated breaking surf waves and shoreline foam hugging every coast.
  - **Terrain-draped animated water (`web/src/map/water-layer.ts`):**
    - `water-layer.ts` implements MapLibre 6.18's `CustomLayerInterface.renderToTerrainTile(gl, options)` and
      `terrainTileRevision` (incremented when the animation frame advances) so when `setTerrain` is active, ocean
      bathymetry, coastal surf, The Maelstrom, and elevated inland lakes/rivers/swamps/lava/fel/tar are rendered directly
      into terrain tile RTTs below `"world"` and `"hillshade"` in one draped pass.
    - When terrain is disabled (`2D`), `water-layer.ts` continues using its fast full-viewport `render()` pass with
      `invertPlaneMatrix`.
  - The animation repaints at 45 fps by default, within 30 to 60 fps.
  - It pauses while the tab is hidden.
  - With `prefers-reduced-motion`, it draws one static frame and stops.
- **The Maelstrom:** the animated water shader renders a procedural swirling vortex in the centre of the Mare Magnum
  (`MAELSTROM_CENTER_ADT`, `MAELSTROM_RADIUS_ADT`) without overlapping Kalimdor, Zephras Isle, or the Eastern Kingdoms:
  - slow, majestic differential spiral rotation, turquoise vortex glow, swirling spiral foam arms and deep abyssal
    central eye integrated smoothly into the Mare Magnum ocean, plus gentle swirl deformation of the surrounding sea;
  - anchored to world coordinates (`u_maelstrom_center`, `u_maelstrom_radius`) and respecting `prefers-reduced-motion`
    (rendering a static vortex frame when `u_time = 0`).
- **Grid-linked review annotations & toolbar (`web/`):**
  - Review annotations and the drawing toolbar activate automatically whenever the user turns on the coordinate grid
    (`gridVisible = true`). When `gridVisible` becomes `false`, any active drawing tool or unsaved draft is cancelled,
    any open annotation drawer closes, and the annotation toolbar and overlay are hidden so the map stays clean.
  - Inside grid mode (`gridVisible = true`), a compact dark/gold floating toolbar provides localized (`es`/`en`) controls
    for drawing (`pin`, `rect`, `polygon`, `arrow`), cancel active drawing (`Esc` or button), a visibility toggle (to
    temporarily hide/show saved annotations while keeping the grid open), and a status filter (`open` / `resolved` /
    `all`) with count badge.
  - MapLibre remains encapsulated in `web/src/map/`; annotation geometry, context calculation (`geometry`, `bbox`,
    `underneath` maps/ADTs/chunks/z8 tiles), and the pure 2D `<canvas>` overlay (`web/src/map/annotation-overlay.ts`)
    live in unit-tested modules under `web/src/map/` without MapLibre imports.
  - Clicking an annotation opens a detail drawer/popover with edit, reply, resolve/reopen, and delete actions.
  - Snapshot capture composites the WebGL canvas, visible grid overlay, and annotation overlay into a single PNG blob on
    save (`once("render")` + `triggerRepaint()` inside MapLibre's render loop so WebGL content is never blank).
- **Build metadata (`web/`):**
  - `gitCommit` and `gitBranch` are injected at build time via Vite `define` / Docker build arguments (falling back to
    `"unknown"` when built outside git).
- Every visible text (including toolbar labels, tool names, kinds, statuses, form prompts, drawer actions, empty/error
  states, and tooltips) is an i18n key with `es` and `en` (neutral Spanish). Both catalogs must have the same keys,
  which a unit test enforces. The language choice is remembered.
- The API logs every request as JSON with `trace_id` and `span_id`, and honors a `traceparent` header. The web app
  sends `traceparent` only on `/api/` requests, never on tiles.
- When no map has been imported, a translated message tells the owner to run `mise run import`.

  - **Foliage impostor layer (`web/src/map/foliage-layer.ts`, `ktx2.ts`, `foliage-format.ts`):**
    - `/tiles/foliage/index.json` lists the species (`fdid`, `path`, `page`, `layerBase`, `viewsPerSide`, `tileSize`,
      `extentYards` and the baked framing `heightYards`, `radiusYards`, `centerZYards`, `halfExtentYards`) and the
      per-ADT `.wti` tiles. Tiles and pages are cache-busted with the index `importedAtMs`; the index itself is
      served `Cache-Control: no-cache`.
    - Each `.wti` tile becomes instanced billboards grouped by atlas page. The shader selects the octahedral view
      with a **+Z (up)** hemisphere (centre = top view, border = horizon), blends the three nearest views, applies
      depth parallax, reconstructs the card normal, writes `gl_FragDepth` and uses the buildings' sun/ambient
      lighting plus a cheap SSS term.
    - Tiles are downloaded and parsed up front, but reach the GPU only when the view needs them: a tile is uploaded
      when it lies inside the visible cell rect (with its one-cell margin), nearest to the camera first. Each tile
      owns one instance buffer; each draw group gets its own vertex array the first time it is drawn. A tile that
      stays outside the view for 300 frames releases its buffers and vertex arrays, keeps its parsed data, and uploads
      again when it comes back. Tile uploads, vertex array creation and atlas upload steps share a 4 ms main-thread
      budget per frame, and the first item of every frame always runs, so work resumes on the next frame.
    - Atlas pages are UASTC KTX2 `TEXTURE_2D_ARRAY`s transcoded with the official Basis Universal wasm (vendored in
      `web/public/basis`, MIT) to BC7 (`EXT_texture_compression_bptc`), ASTC 4x4 or plain RGBA8, and uploaded with
      mips. Each texture is uploaded in steps of at most 1 MiB (a run of layers of one mip level per
      `compressedTexSubImage3D` call), so no single step stalls a frame; a page is ready only when every level of both
      textures is complete.
    - Uploads are also paced in bytes. Every texture or buffer upload above 64 KiB (atlas steps, tile instance buffers,
      building textures and building meshes) first asks the shared per-frame GPU upload allowance
      (`web/src/map/gpu-upload-budget.ts`, 2 MiB per frame, replenished on MapLibre's `render` event), because a backed-up
      GPU process stalls the main thread by bytes sent, not by call count. The first upload of every frame always runs;
      refused work stays queued and resumes next frame.
    - Atlas pages are requested only for tiles whose trees can reach the far fade end on screen. `tileMayShowTrees`
      projects the tile's tallest tree (span times scale, exaggeration, LOD bias) with a pinhole camera at the distance
      to the nearest point of the tile's ADT footprint, and errs toward a larger size. Tiles that fail the test keep
      their idle pages and show as `ready` in the loading-chunks overlay, not as queued.
    - The layer draws at `FOLIAGE_MIN_ZOOM = 8` (the map caps zoom at 10), honours the `Trees` toggle and only in
      the realistic style; the `WMB2` tree batches are disabled so nothing is drawn twice.

## Behavior / scenarios
- **Given** both continents were imported, **when** the owner opens `127.0.0.1:3100` or zooms all the way out, **then**
  Kalimdor and the Eastern Kingdoms show together, side by side, and they can zoom smoothly down to one ADT.
- **Given** the world view, **when** the owner picks Kalimdor, Zephras Isle, or Eastern Kingdoms, **then** the camera
  flies smoothly to centre that exact landmass on screen without horizontal bounds blocking the framing, and picking
  World flies smoothly back out to both continents centred.
- **Given** the map viewer is open, **when** the owner toggles the coordinate grid button in the top bar, **then** the
  `0..128` ADT grid appears with zoom-adaptive steps (`8 / 4 / 1`), `X`/`Y` labels, a cursor readout of world and local
  continent ADT coordinates, and the review annotation toolbar + overlay. Turning the grid off hides them and cancels
  any active draft.
- **Given** an ADT with verified liquids (ocean, still lake, river, swamp, magma/lava, fel/slime, or tar), **when** the
  owner views it on the map, **then** those liquid areas are transparent in the tile layer and rendered by the matching
  animated category shader from `/tiles/world/liquids.png` (ocean with bathymetry and breaking beach surf, calm lakes
  with in-place breeze ripples, rivers flowing downhill along `(G, B)` toward the sea, murky swamp, glowing magma,
  bubbling fel slime, or viscous tar), while the land is the baked/minimap terrain.
- **Given** the owner has reduced motion set, **when** the world is shown, **then** the water and Maelstrom render as
  one still frame and camera transitions are instant.
- **Given** the map viewer is open, **when** the owner views the centre of the Mare Magnum between Kalimdor and the
  Eastern Kingdoms, **then** The Maelstrom renders as an animated swirling vortex with spiral foam and a dark central
  eye anchored to world coordinates (or as one still vortex frame when `prefers-reduced-motion` is set).
- **Given** the map viewer is open and DEM tiles are present, **when** the style loads or the owner clicks the `2D / 2.5D`
  button, **then** 2.5D `dem-terrain` relief (with shadow-only hillshade, terrain-draped animated liquids, and
  terrain-following grid lines) and 3D buildings stay active across both `0°` top-down (`2D`) and `52°` tilted (`2.5D`)
  camera presets without disabling terrain or buildings.
- **Given** `/tiles/3d/index.json` and `WMB2` `.wmb` tiles exist, **when** the owner views cities or towns at any zoom
  level (`BUILDINGS_MIN_ZOOM = 0`) with `Buildings` enabled, **then** textured 3D buildings and `MLIQ` city liquids
  render depth-occluded by terrain and can be toggled via the TopBar `Buildings` button; when `/tiles/3d/index.json` is
  absent (`404`), the layer stays a silent no-op with zero console errors.
- **Given** the map viewer is focused (and focus is not inside an editable input), **when** the owner holds `W`/`A`/`S`/`D`
  (optionally with `Shift`), **then** the map pans smoothly (`650` px/s base, `2.0×` with `Shift`, normalized diagonals).
- **Given** nothing was imported yet, **when** the owner opens the app, **then** a translated message says to run
  `mise run import`.

- **Given** `/tiles/foliage/index.json` and its KTX2 pages exist, **when** the owner zooms into a forest in 2.5D
  with the realistic style and `Trees` enabled, **then** every baked species renders as an impostor that turns with
  the camera, keeps its parallax and depth, and disappears with the toggle; missing foliage assets are a silent
  no-op.

## Notes
- The geometry (ADT ↔ lng/lat, bounds, tile URLs) is a pure module (`web/src/map/terrain-geometry.ts`), unit-tested.
  `web/src/map/terrain-map.ts` is the only module that imports MapLibre.
- Water outside the land is rendered by the procedural animated liquid WebGL custom layer below the raster tiles.

## Loading UI

- Initial load displays a single WoW-styled full-screen splash (`AZEROTH ATLAS`) with one golden progress bar until the base map is ready.
- All subsequent background loads (terrain, 3D buildings, foliage, points) converge into a single compact bottom status message (`.loading-bottom-pill`), never multiple simultaneous bars.
