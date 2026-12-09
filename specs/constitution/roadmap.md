# Roadmap

Each item is one change under `specs/changes/{name}/`. A phase is reviewable in one sitting. Items are checked off
by removal: when a change is merged, its items leave this file.

## Phase 2: Data and points
- [ ] Postgres schema and importer for zones and coordinate transforms.
- [ ] Service points (flight masters, inns, banks, auction houses, trainers) imported from QuestieDB, cross-checked
      against OpenMap, icons converted to PNG.
- [ ] Herb and ore nodes (GatherMate2_Data and the owner's SavedVariables); objects and fishing pools where data exists.
- [ ] Transport lines: flight paths from the client DB2 tables; boats and zeppelins from OpenMap crossings.
- [ ] Low-poly boat and zeppelin meshes extracted from the client as `WMB2`.
- [ ] Mob data: spawns and drops, without percentages.
- [ ] User points: add, edit, delete (stored in Postgres).
- [ ] Cartographic style preset (clean default; the textured look stays as the realistic style).

## Phase W: WebGPU renderer and Rust importer
Defined by `specs/changes/webgpu-architecture/`. Phases A to D are ordered; the importer track runs alongside them.

### Phase A: Foundation and first map
- [ ] Monorepo layout: `apps/web`, `packages/engine`, `packages/api-client`, `crates/`.
- [ ] Engine skeleton: device, clock, camera, scheduler, budgets, stats, workers, logger.
- [ ] Imagery and DEM terrain for one continent, KTX2 tiles.
- [ ] UI shell: Svelte 5, shadcn-svelte, Tailwind v4 tokens, i18n es and en, unsupported-browser message.
- [ ] Fast-load rules: lazy engine chunk, lazy panels, shell at most 150 KB gzip, first pixels under 1.5 s.
- [ ] Quality gates in `mise run check` and coverage gates in `mise run test`.
- [ ] Spikes S1 to S8 (see the change's `proposal.md`).

### Phase B: Buildings and water
- [ ] Buildings: `WMB2` v3 tiles, KTX2 building textures, LOD tiers.
- [ ] Water: liquids category map, per-category shaders, coast field, The Maelstrom.
- [ ] Hillshade computed on the GPU; continent silhouettes below zoom 5.5.

### Phase C: Foliage and shadows
- [ ] Foliage instances resident on the GPU; compute culling; indirect draws.
- [ ] Impostors (KTX2 pages) and near meshes; wind and fades.
- [ ] Contact shadows.

### Phase D: Overlays, labels and tools
- [ ] Picking through a GPU id buffer.
- [ ] MSDF labels and icon atlas.
- [ ] Grid overlay, routes, zones, points and moving transports.
- [ ] Annotation tools: pin, rect, polygon, arrow; drawer; snapshot.
- [ ] Search (server-side) with layer filters and the mob card.
- [ ] Terrain view for every continent in one world space; animated fly-to between continents.

### Importer track
- [ ] Benchmark each Python stage.
- [ ] `wowread` crate with golden tests.
- [ ] `bakers` and `cli` ported stage by stage; each Python stage retired after parity.
- [ ] Impostor bake on wgpu.

## Phase 4: Routes
- [ ] Navmesh from terrain (Recast/Detour), stored and served by the API.
- [ ] Transport edges: flights, boats and zeppelins with estimated waits.
- [ ] A to B and multi-stop routing drawn with legs and an estimated time.
- [ ] Buildings added to the navmesh (walls, gates, bridges).

## Phase 5: World map and more data
- [ ] Parchment world map view stitched from zone art.
- [ ] Gathering view: heatmap per herb or mineral, best zones for a skill level.
- [ ] Drop percentages where a source exists, labelled "estimated" or "no data" otherwise.

## Later
- [ ] Exact liquid types from `LiquidType.db2`, with per-liquid animation.
- [ ] High-definition ground: 2048 or 4096 px per ADT, with minimap buildings, trees and water on top.
- [ ] Dungeons in 3D as separate map spaces (interiors, bosses in order with loot).
- [ ] Guides: step-by-step, shown on the map and in the panel.
- [ ] Animated NPCs and creatures (M2 skeletal animation, GPU skinning).
- [ ] Trees and small doodads in 3D.
- [ ] Verify against client data: boat and zeppelin schedules, Deeprun Tram, portals, Questie and GatherMate2 coordinate ranges, wowforevermap continent offsets.
