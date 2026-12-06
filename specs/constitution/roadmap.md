# Roadmap

Small, sequenced phases. Each phase is a chunk a human can review in one sitting.
Check items off as their change is archived. The version order (V1 to V4, then "at the end") was agreed with the owner
on 2026-11-28. It is shown in board 6 of the mockup: https://claude.ai/artifact/GPAEY68kuEdwrTkMXraj2X

## Phase 1: Walking skeleton
- [x] Repo tooling: `mise.toml` (Node, Python, uv) and `docker-compose.yml` with `db`, `api` and `web`, using
      the ports from the tech stack and OpenTelemetry logging wired end to end.
- [x] Importer v0: our own reader (`wowread`) reads the client read-only and turns the minimap tiles for **one** continent into a WebP tile
      pyramid.
- [x] A MapLibre GL Terrain view of that continent at `127.0.0.1:3100`, with the i18n scaffold (es/en).

## Phase 1a: Review annotations (visual feedback tool)
- [x] Map annotation toolbar (`es`/`en`): draw `pin`, `rect`, `polygon`, and `arrow` shapes directly on the map,
      view/edit/reply/resolve/delete via popover/drawer, toggle visibility, and filter `open` / `resolved` / `all`.
- [x] Automatic context and PNG snapshot capture on save (world-grid & lng/lat geometry + bboxes, underlying maps/ADTs/chunks/z8
      tiles, camera, visible layers & settings, build git metadata + `/api/maps` import info, client viewport/UA, and
      composited viewport PNG snapshot).
- [x] PostGIS-backed API & storage (`db/migrations/003_annotations.sql`, `/api/annotations` CRUD + replies + status +
      `snapshot.png`, `wowmap-annotations` Docker volume, OpenTelemetry + pino logging).
- [x] Developer & agent workflow: `mise run annotations` CLI task and `AGENTS.md` rule to inspect open annotations before
      map work and reply/resolve fixes.

## Phase 1b: 3D prototype on the Eastern Kingdoms (chosen by the owner on 2026-11-29)
Tests the "one map that tilts" technique (`.me/research/3d-technique/findings.md`) before V1 is built on it.
- [x] A flat CRS in MapLibre (`addProjection` or `identity`): the existing tiles render the same, and pins and lines
      still work.
- [x] The importer reads ADT heights with `wowread` and bakes lossless terrain-RGB DEM tiles for map 0.
- [x] The map tilts from 2D into 3D relief with hillshade (mouse and a 2D/3D button with an animated camera), with no
      view switch.
- [x] The owner reviews it: even relief, smooth tilting, and the maximum pitch without artifacts. Adopt the technique
      or fall back to a separate three.js view.

## Phase 2: V1, Terrain and all points
- [x] Import observability: JSONL log sink (`--log-file`/`IMPORT_LOG_FILE`), per-phase `foliage.*_progress`
      events and a standalone viewer/CLI (`tools/log-viewer`, `mise run logs:viewer`) with full logs, phase
      percentage/ETA, page counters and whole-file search.
- [ ] Foliage impostor LOD: instanced species, KTX2 octahedral impostor atlases and a hybrid near 3D mesh.
      *In progress (2026-12-06): the impostor path is built and rendering (483 species, 128 px 8x8 UASTC KTX2 →
      BC7, `foliage` custom layer with 3-view blend + parallax + `gl_FragDepth`); the near 3D mesh and the LOD
      dither are still pending.*
- [ ] Cartographic `Map` style preset (clean default: flat-coloured buildings, no foliage, calm liquids and a soft
      hillshade; the current textured look stays available as `Realistic`).
- [ ] Terrain view for every continent (Eastern Kingdoms, Kalimdor, Zephras Isle), with relief shading from the
      heights.
- [ ] Postgres schema and importer for zones and coordinate transforms.
- [ ] Service pins (flight masters, inns, banks, auction houses, trainers and more) from QuestieDB, cross-checked against OpenMap's
      points, with OpenMap's icons converted to PNG.
- [ ] Herb and ore nodes (GatherMate2_Data plus the owner's SavedVariables), and objects and fishing pools where data
      exists.
- [ ] Transport lines: flight paths (client tables), boats and zeppelins (OpenMap crossings).
- [ ] Layer filters and search (es/en).
- [ ] Mob card: spawns, drops (who drops it, no %), and a "nearest spawn" button.
- [ ] User points: add, edit and delete, stored in Postgres.

## Phase 3: V2, 3D (pending the Phase 1b result)
- [ ] Per-ADT terrain mesh (heights, holes, water) with the minimap image draped on top, in three.js with orbit, tilt,
      rotate and zoom.
- [ ] Pins and user points pinned to the 3D terrain (flat pins, not models).
- [x] Low-poly buildings and cities (exteriors only, textured `WMB2` meshes and `MLIQ` city liquids in always-on 2.5D).

## Phase 4: V3, Real routes
- [ ] Navmesh from terrain (Recast/Detour), stored and loaded by the API.
- [ ] Transport edges: flights, boats and zeppelins with estimated waits. The tram and portals are entered by hand.
- [ ] A to B (and multi-stop) routing drawn FlowUp-style, with legs and an estimated time.
- [ ] Low-poly buildings added to the navmesh (walls, gates, bridges).

## Phase 5: V4, World map and more data
- [ ] World map (parchment) view stitched from the zone art.
- [ ] Gathering view: where each herb or mineral grows, as a heatmap, with the best zones for a skill level.
- [ ] Drop percentages where a source exists, labeled "estimated" or "no data" otherwise.

## At the end
- [ ] Dungeons in 3D (interiors, bosses in order with their loot).
- [ ] Guides: step-by-step, shown on the map and in the panel.

## Backlog / research (not yet scheduled)
- **Exact liquid types** (owner, 2026-11-29: "everything exact"). Read `LiquidType.db2` with `wowread` (a DB2 reader)
  to classify every MH2O liquid id by its real name and kind, which replaces the colour-based guess in
  `importer/src/wowmap_import/liquid.py` and settles 1338, 1339 and 1340. Then give each liquid its own animation:
  waves for the sea, bubbling lava, green slime.
- **High-definition 2D ground** (owner, 2026-11-29: "for later"). For now the map uses the minimap, the best ready-made
  image at 512 px per ADT. Later: bake the ground from the terrain texture layers at 2048 or 4096 px per ADT, and keep
  the minimap's buildings, trees and water on top. See `.me/research/map-resolution/findings.md`.
- Street view (first-person walk).
- A "living world": animated mobs and NPCs (the data and glTF models we store would support it).
- Trees and small doodads in 3D, as simple shapes.
- A WinUI 3 + WebView2 single-`.exe` shell.
- Unverified: boat and zeppelin schedules, the Deeprun Tram, portals, the exact coordinate ranges in Questie and
  GatherMate2, and the wowforevermap continent offsets against client data. See KB docs `01` and `23`.
