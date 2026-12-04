# Spec delta: world-layout

## Capability: client-import (modified)

### Added / changed requirements
- Supported maps: 0 (`azeroth`, Eastern Kingdoms), 1 (`kalimdor`, Kalimdor), and 2991 (`zephras`, Zephras Isle / Isla
  Zephras, 72 ADTs).
- **World layout:** a layout table in the importer gives each map an integer world offset in ADTs (`world_x`,
  `world_y`). A continent's ADT (x, y) lands on world cell (x + world_x, y + world_y) of a 128 × 128 world grid.
  - The layout is ours. It places the real continental landmasses of Kalimdor (west) and the Eastern Kingdoms (east)
    centred on the 128 × 128 world grid with a central Mare Magnum sea channel of 26 ADTs between them, and places
    Zephras Isle (`map_id = 2991`, `world_x = 36, world_y = 17`, ADT `25..33, 22..29`) in the upper-centre Mare Magnum
    at world cells `x = 61..69, y = 39..46` without overlapping either continent or The Maelstrom.
  - **Debug / removed island exclusion:** the importer explicitly excludes debug and cut islands during terrain import
    — **GM Island** (`kalimdor`, ADTs `0..2, 0..2`) and **Gillijim's Isle** (`azeroth`, ADTs `25..27, 56..57`) — so
    they are neither imported into the world pyramid nor allowed to skew continent framing.
  - Continents and islands must never overlap. The importer checks this and fails loudly if they do.
- **World tiles:** `/tiles/world/{z}/{x}/{y}.webp`, 512 px, full pyramid `z0..z8` stored locally.
  - Each ADT is baked at Full HD (`1024 × 1024` px, 1:1 with the `16 × 64` `MCAL` splat grid) from `_tex0.adt`
    (`MDID` diffuse BLPs resolved to their locally indexed CASC variant with specular alpha discarded, `MCLY`, and
    `MCAL` uncompressed 8-bit or RLE alpha) shaded with root `.adt` `MCNR` directional normals and `MCCV` vertex
    tinting, falling back to the `512 × 512` minimap upscaled to `1024 × 1024` if `_tex0.adt` is absent or fails.
  - **Coast edge fading and WebP bleed:**
    - `Placement` carries an optional per-map `mccv_void_fade` smoothstep range (`(0.15, 0.6)` for map `2991` / Zephras
      Isle, `None` for maps `0` and `1`), flood-filled (`4`-connected) from transparent void and outer ADT border
      pixels (`MCCV` Rec.709 luminance `< 0.6`) so dark interior terrain on continents and islands is preserved while
      Zephras' dark `MCCV` outer rim fades cleanly to transparent.
    - A void-connected soft RGB ramp (`4..16`) replaces the hard `<= 4` void-black cut, eliminating salt-and-pepper
      speckle along coastlines.
    - Before WebP encoding (`_save_webp`), edge RGB colour is bled into transparent (`alpha = 0`) pixels so YUV 4:2:0
      compression does not introduce dark chroma fringes along transparent borders.
  - At `z8`, each world cell (one ADT) spans `2 × 2` tiles (`512 × 512` px each, `256 × 256` tiles across the world).
  - `z7` to `z0` merge `2 × 2` tiles (at `z7`, one tile is one ADT; `z0` is the whole world), keeping all resolutions
    on disk.
  - Importing a map rewrites its `z8` tiles, then rebuilds only the parents (`z7..z0`) it touched, reading any other
    map's `z8` tiles already on disk. One continent can be re-imported without losing the other.
- `wowmap-import terrain --map-id <id>` imports one map. `--all` imports every supported map.
- The `maps` row also stores `world_x` and `world_y`.
- Replaced: the per-map `/tiles/terrain/{mapId}/...` pyramid. The importer deletes the old folder.

### Added: liquid transparency (animated water)
- **Liquid parsing (`wowread`):** the `MH2O` chunk of each ADT root file is parsed into a 128 × 128 cell map (one cell
  per 1/16 of an ADT, which is 8 × 8 per map chunk). Each cell holds the liquid type id of the instance that covers it,
  or "no liquid". The parser honours instance rectangles and exists bitmaps, and it only parses bytes.
- **Transparency & category mask (importer):** on every `1024 × 1024` Full HD ADT prior to splitting into `z8` tiles, all verified `LiquidType.db2` liquids become
  transparent so the WebGL shader underneath renders and animates them. The cell map is upscaled to 512 px and
  blurred by 2 px, so the coast fades. Only the verified types in `TRANSPARENT_LIQUID_TYPES` are transparent:
  water/ocean (`1250`, `1338–1340`, etc.), swamp/muddy water, magma/lava (`7`, `1267`, etc.), fel/slime, and tar (`1284`,
  Tar Pits); unlisted/unknown types stay opaque. ADTs without `MH2O` stay opaque, except straight edge strips on ocean
  ADTs lacking `MH2O` which the importer cleans to transparent; missing ADTs stay absent (transparent).
- **Compact liquid category & river-flow map (`/tiles/world/liquids.png`):** the importer generates a single
  `2048 × 2048` RGB PNG covering the whole `128 × 128` world grid (16 × 16 px per ADT). The red channel (`R`) encodes
  7 discrete liquid categories (`0` = ocean, `42` = still lake, `85` = river, `128` = swamp/muddy, `170` = lava/magma,
  `212` = fel/slime, `255` = tar/brea), and `G`/`B` encode the real downhill river flow vector derived from `MH2O`
  heights (centred at `128, 128` for zero flow).
- The pyramid keeps the alpha channel when it merges tiles (WebP with alpha).
- The import logs, per run: ADTs with liquid, ADTs without, liquid cells, transparent cells, cells per liquid type id,
  and liquid read errors (each one is a warning, the tile stays opaque).

## Capability: map-viewer (modified)

### Added / changed requirements
- `GET /api/maps` returns `{ world, maps }`:
  - `world` has the world size (128 ADTs), the zoom range (0 to 8), the tile size (512 px) and `importedAt`, the newest
    import of any map (null when nothing was imported);
  - each map also has `worldX` and `worldY`, which are null for a map imported before the world layout.
- **Static tile serving (`web/Caddyfile`):** under `/tiles/*`, Caddy answers HTTP **204 No Content** for missing
  `*.webp` tiles (so MapLibre treats open-sea tiles as empty/transparent without 404 console or network errors), while
  existing `.webp` tiles return `200` with `Content-Type: image/webp` and `Cache-Control: public, max-age=31536000, immutable`.
- The map shows the whole world pyramid as one raster source.
  - Minimum zoom (`minZoom`) and pan limits (`maxBounds`) are computed dynamically from the browser viewport width and
    height (`W × H`), and recalculated on `resize`.
  - On load and when picking `World`, both continents are horizontally centred filling the viewport, without allowing
    the user to zoom out or pan into large expanses of empty sea above, below, or on the sides (leaving only a small sea
    margin around the continents).
  - Continent framing ignores outlying remote islands (such as GM Island) so the real continental landmass is centred.
- The continent picker sits in the top bar in west-to-east geographical order with `World` in the centre:
  `Kalimdor · World · Zephras Isle · Eastern Kingdoms` (`Kalimdor · Mundo · Isla Zephras · Reinos del Este` in `es`,
  with i18n labels including `maps.2991`).
  - Picking an individual continent (`Kalimdor` or `Eastern Kingdoms`) flies the camera smoothly (about 1.2 s, eased)
    to centre that exact continent on screen at a zoom level that frames it cleanly without being blocked by horizontal
    pan limits (`maxBounds`).
  - Picking `World` flies the camera smoothly back out to show both continents centred together.
  - Camera transitions never jump (except instant moves when `prefers-reduced-motion` is set).
- **Optional world coordinate grid:** an ON/OFF toggle button in the top bar (off by default) controls a `0..128` ADT
  coordinate grid overlay rendered without external assets or fonts:
  - zoom-adaptive grid step of `8`, `4`, or `1` ADTs;
  - `X` and `Y` axis labels along the grid;
  - live cursor coordinate readout showing the world cell and, when over a continent, the continent-local ADT coordinates.
- **Regression policy:** every visual or positioning bug reported using grid coordinates must be fixed together with an
  automated regression test.
- **Animated liquids:** a WebGL custom layer draws a procedural liquid shader over the whole viewport, below the tiles,
  so the sea and inland liquids fill the view at every zoom, pan and rotation. The shader maps each pixel back to world
  coordinates, so patterns stay anchored to the world, and samples in world-cell units, so they look the same at every
  zoom with no seams between tiles.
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
  - The animation repaints at 45 fps by default, within 30 to 60 fps.
  - It pauses while the tab is hidden.
  - With `prefers-reduced-motion`, it draws one static frame and stops.
- **The Maelstrom:** the animated water shader renders a procedural swirling vortex in the centre of the Mare Magnum
  (`MAELSTROM_CENTER_ADT`, `MAELSTROM_RADIUS_ADT`) without overlapping Kalimdor, Zephras Isle, or the Eastern Kingdoms:
  - slow, majestic differential spiral rotation, turquoise vortex glow, swirling spiral foam arms and deep abyssal
    central eye integrated smoothly into the Mare Magnum ocean, plus gentle swirl deformation of the surrounding sea;
  - anchored to world coordinates (`u_maelstrom_center`, `u_maelstrom_radius`) and respecting `prefers-reduced-motion`
    (rendering a static vortex frame when `u_time = 0`).
- Every camera change from the UI is animated, and the animations honor `prefers-reduced-motion` (instant moves when
  it is set).

### Added scenarios
- **Given** both continents were imported, **when** the owner zooms all the way out, **then** Kalimdor and the
  Eastern Kingdoms show together, side by side.
- **Given** the world view, **when** the owner picks Kalimdor or Eastern Kingdoms, **then** the camera flies smoothly to
  centre that exact continent on screen without horizontal bounds blocking the framing, and picking World flies smoothly
  back out to both continents centred.
- **Given** the map viewer is open, **when** the owner toggles the coordinate grid button in the top bar, **then** the
  `0..128` ADT grid appears with zoom-adaptive steps (`8 / 4 / 1`), `X`/`Y` labels, and a cursor readout of world and
  local continent ADT coordinates.
- **Given** an ADT with verified liquids (ocean, still lake, river, swamp, magma/lava, fel/slime, or tar), **when** the
  owner views it on the map, **then** those liquid areas are transparent in the tile layer and rendered by the matching
  animated category shader from `/tiles/world/liquids.png` (ocean with bathymetry and breaking beach surf, calm lakes
  with in-place breeze ripples, rivers flowing downhill along `(G, B)` toward the sea, murky swamp, glowing magma,
  bubbling fel slime, or viscous tar), while the land is the minimap.
- **Given** the owner has reduced motion set, **when** the world is shown, **then** the water is one still frame.
- **Given** the map viewer is open, **when** the owner views the centre of the Mare Magnum between Kalimdor and the
  Eastern Kingdoms, **then** The Maelstrom renders as an animated swirling vortex with spiral foam and a dark central
  eye anchored to world coordinates (or as one still vortex frame when `prefers-reduced-motion` is set).
