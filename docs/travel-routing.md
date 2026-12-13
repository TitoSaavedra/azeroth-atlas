# 3D Travel Routing Design

Design for A-to-B and multi-stop 3D routing across WoW Forever (`_forever_`).

## 1. Prerequisites and build sequence

1. **Water & Buildings** (WebGPU Phase B) and **GPU Picking, Map Markers, Labels & Search** (Phase D essentials) are shipped on `main` (Milestone 1: `#13`, `#14`; PRs `#30`, `#31`, `#32`). Phase C Foliage remains deferred.
2. Layer **3D Travel Routing** on top: navmesh baker (`#15`), Rust router service + transport graph (`#16`), and Route UI + Walkability debug overlay (`#17`).
3. Sequence `#15` after (or rebased on) open PR `#28` (`crates/wowread` `adt.rs`/`liquid.rs` and `Cargo.lock`) so Rust workspace changes do not collide.

## 2. Two-layer extensible routing model

- **Layer 1 — Per-continent 3D Recast/Detour navmesh:** Tiled 3D navmesh (1 tile per ADT, 533.33 yards square), stored as plain files in the `wowmap-tiles` volume (never in Postgres) and loaded lazily on demand. Polygons store surface area tags (`ground`, `steep`, `shallow_water`, `deep_water`, `blocked`). Changing character movement speed (`walk`, `60%`, `100%`, class travel bonuses) swaps query-time speed multipliers without rebuilding navmesh tiles.
- **Layer 2 — World transport hypergraph:** Directed edges for flight paths, boats, zeppelins, the Deeprun Tram, elevators, and custom WoW Forever crossings, each snapped to its 3D terminal on the navmesh with faction, fare, estimated wait, and discovery rules.
- **Unified output:** Every query returns `legs[]` (`mode`, `polyline3d`, `durationSec`, `distanceYd`, `fareCopper`, `isEstimated`, `warnings[]`) using raw unscaled world coordinates (`worldXYZ` yards) so new transport modes or multi-stop tours stack cleanly.

## 3. 3D collision geometry inputs

All geometry comes strictly from the local read-only `_forever_` client:

- **Terrain:** `MCNK` / `MCVT` triangles (4.17-yard vertex spacing), `MCNK.holes` (caves, mine shafts, mountain tunnels), and `MCNK.flags & 0x2` (`FLAG_IMPASS` invisible mountain walls).
- **Liquids:** ADT `MH2O` and WMO `MLIQ` surfaces compared against terrain/floor elevation.
- **WMOs (buildings, bridges, tunnels, city walls, dams):** `MOVT`/`MOVI` plus `MOPY`/`MPY2` keeping collision-only faces (`0xFF`/`0xFFFF` instead of dropping them as visual baking does) and interior WMO doodad placements (`MODD`/`MODS`).
- **M2 collision hulls:** `MD20` physics `bounding_triangles` for rocks, fences, docks, and small wooden bridges. Never use visual M2 skins so grass, bushes, and banners never block movement.

## 4. Walkability, slopes, water, hazards, and elevators

- **WoW player slope physics:** **50 deg hard slip ceiling** (`cos(50°) ≈ 0.6428`).
  - `0–46°`: normal walkable ground.
  - `46–50°`: tagged `steep` (higher travel cost, rendered with a dashed warning style on the map, toggleable at query time).
  - `> 50°`: hard blocked.
- **No cliff jumps:** Bidirectional navmesh connections with standard player step height (~0.8 yd) prevent lethal drop-offs and one-way valley traps.
- **Water and hazards:**
  - Shallow water (`< 1.5 yd` depth): normal walk/mount movement.
  - Deep water (`>= 1.5 yd`): forces swim speed (`4.72 yd/s` vs `7.0 yd/s` base run, accounting for dismount) with a coastal cap against fatigue ocean.
  - Hazardous liquids (`SPECIAL_LIQUID_TYPES`: lava, magma, fel/slime, tar): hard blocked.
- **Elevators:** Moving vertical lifts (Undercity, Thunder Bluff, Thousand Needles Great Lift, custom lifts) modeled as Recast/Detour `OffMeshConnection` links between top and bottom floors with an estimated wait time.

## 5. Character profile and danger handling

- **Profile (Postgres):** Faction-agnostic schema, validated first on **Horde / Undead**:
  - `faction` (`alliance` | `horde`)
  - Movement mode (`walk`, `mount60`, `mount100`, class travel bonuses)
  - `level` (integer 1–60+)
  - Unlocked flight-point IDs (all faction flight points enabled by default; toggleable per node)
  - `hearthstone` innkeeper bind (optional leg toggle)
  - Enemy hub awareness
- **Danger policy:** Never silently block or hide routes through danger. Always compute and return the route with explicit warning badges on legs crossing high-level zones (`zoneMinLevel > playerLevel + 3`) or enemy faction hubs, and automatically surface a **Safer** comparison card whenever a safer alternative exists.

## 6. Transport and zone data sources (Hybrid)

- **Automatic client extraction:** `_forever_` DB2 tables (`TaxiNodes`, `TaxiPath`, `TaxiPathNode`, `AreaTable`) for flight networks, fares, flight durations, and zone boundaries, paired with QuestieDB Forever for NPCs, guards, innkeepers, and zone levels.
- **Curated local config:** Versioned seed/config for server-driven boats, zeppelins, Deeprun Tram, elevators, and custom WoW Forever crossings (such as Zephras Isle). Non-DB2 schedules and waits are flagged `isEstimated: true` until measured in-game.

## 7. Runtime architecture

- **Rust `router` crate + Docker service:** Lives in the Cargo workspace (`crates/router`) and runs as a lightweight `router` service in Docker Compose behind Hono (`POST /api/route`), keeping `api/` pure TypeScript and `apps/web` under its 150 KB shell bundle budget.
- **Tile caching and churn tests:** Lazy per-ADT navmesh loading with a bounded LRU memory cache for sub-50 ms typical continent/cross-continent queries (`p95 < 50 ms`). Include LRU eviction/churn stress tests to prevent unbounded memory growth.
- **2.5D vertical alignment:** The router emits raw `worldXYZ` yards; `packages/engine` scales Z by `TERRAIN_EXAGGERATION * tiltFactorFromPitch(pitchDeg)` (`0.55` max exaggeration) so route ribbons and walkability overlays sit flush on displaced terrain, bridges, and elevators.
- **Port allocation:** Reserve the `router` service port in `docs/urls.md` before adding the service to Compose.
- **Recast/Detour binding:** Spike pure-Rust Recast/Detour (`rerecast`) against an isolated C++ Recast/Detour FFI adapter crate (`#![allow(unsafe_code)]` scoped strictly to that FFI crate so `wowread` and `bakers` retain `#![forbid(unsafe_code)]`).
- **Portability note:** Core outputs plain `(mapId, worldXYZ)` waypoint legs; WoW client export/addon remains out of scope per `docs/tech-stack.md`.

## 8. Map UX and validation corridors

- **Multi-stop Route panel (`apps/web`):** Supports `A -> B -> ...` stops picked via 3D map click, markers, or search. Lazy-load the panel on first open to stay within the `150 KB` gzip shell bundle budget (`121.3 KB` after M1, `~28.7 KB` headroom).
- **Comparison cards:** `Fastest`, `Safer` (auto-added when fastest crosses danger), `Cheapest / Eco`, and `Ground-only`, displaying total time, copper fare, warning/estimated badges, and an expandable step list.
- **3D route ribbon (`packages/engine`):** Color-coded per leg mode (`walk`, `swim`, `flight`, `boat`, `zeppelin`, `elevator`, `steep`).
- **Unwalkable click snap:** Clicking a roof, ocean, or cliff snaps within ~40 yd to the nearest walkable navmesh point with a dashed stub and notice; unreachable destinations fail cleanly without drawing fake straight lines.
- **Walkability debug overlay:** Toggleable 3D overlay coloring terrain/buildings by `walkable`, `46–50° steep`, `blocked`, and `off-mesh links` so mountain passes can be inspected directly. New engine layers for route/walkability must cap residency slots to pool capacity, protect active `uploading` slots in `VramLru`, cancel off-screen `UploadQueue` jobs, schedule via `PRIORITY_BAND_*` below `imagery`/`dem`, align 2.5D `heightRangeYards` with terrain, and keep idle frames at `0`.
- **Verification beyond synthetic bench:** Alongside `mise run bench`, pass a live Playwright WebGPU verification over real `_forever_` data in both 2D and 2.5D across all validation corridors below (with Walkability toggled on/off).
- **Initial validation corridors (Horde Undead):**
  - Brill -> Undercity (tests Undercity elevator off-mesh link and WMO interior navigation).
  - Tirisfal Glades -> Silverpine Forest -> Hillsbrad Foothills (tests level-12 safe route vs Western Plaguelands level 50+ warning + `Safer` card).
  - Tirisfal Glades zeppelin tower -> Orgrimmar / Grom'gol (tests zeppelin terminal snapping and `isEstimated` wait).
  - Mountain pass / bridge / tunnel checks (e.g., Dun Morogh / Loch Modan tunnels and stone bridges).

## 9. Boat and zeppelin legs (accepted by the planner later)

- The router must accept boat and zeppelin edges as normal legs, not only ground paths: `mode` is `boat` or `zeppelin`, they cost no walking, and a route that needs a crossing uses them.
- Data source: `OpenMap/Data/Forever/Places.lua` terminal pairs (origin, destination, continent, coordinates). The client carries no path or timetable, so the leg is a local, curated spline between the terminals and its schedule is flagged `isEstimated: true`.
- Movement model to mirror (observed on warcraftmaps.com, technique only, no route or art data reused): Catmull-Rom spline over waypoints with an arc-length table; traverse time `sail = max(7, length / 13)` seconds; dwell at each end `wait = 1.5 + min(stops, 120) / 30`; cycle `2 * (sail + wait)` (out, dwell, back, dwell); deterministic per-route phase; eased progress `0.45 * t + 0.55 * smoothstep(t)`.
- Waiting at a terminal is part of the leg time and shows as an estimated wait; the 3D vessels move along the same spline in `packages/engine` and rest at the terminals.
- This note is the acceptance requirement: after the first boats and zeppelins land, the route planner and the `Route` panel must offer and accept these legs for multi-modal routes.
- **Separate optimized Rust baker:** the boat and zeppelin assets are built by their own crate and binary (`crates/vessels`), not by `wowmap-import`. It runs in release with LTO, converts the M2 models to GLB with meshopt and KTX2 textures, and writes to the `wowmap-transport` volume that Caddy serves read-only at `/tiles/transport/`. The tile pyramid volume is never touched by this baker.
