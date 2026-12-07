# Tech Stack

Decided with the owner on 2026-11-28. Research behind these choices:
`X:\Github\Personal\wow-forever-kb\docs\23-local-map-app-research-2026-11-28.md` and `docs\01-routing-and-maps.md`.

## Languages & runtimes
- **TypeScript** (strict) on **Node** for the web frontend and the API.
- **Python** (run with **uv**) for the importer.
- Versions are pinned in `mise.toml` (`[tools]`). Every command runs through `mise run` tasks.

## Frameworks
| Part | Technology | Role |
|---|---|---|
| Web app | **Vite + TypeScript + Svelte** | UI: the map, a MapGenie-style side panel, layer filters, search and cards |
| 2D map | **MapLibre GL JS**, 512 px WebP raster tiles in the standard XYZ scheme, GeoJSON sources with built-in clustering for pins | The Terrain view and the World map view, drawn on the GPU: continuous wheel zoom with inertia, rotation, and tens of thousands of pins without lag |
| 3D view | **MapLibre GL tilt + three.js custom layers** (under evaluation in Phase 1b) | One map that tilts from 2D into 3D: `raster-dem` relief baked from the ADT heights on a flat CRS, with buildings and water as custom WebGL/three.js layers sharing the camera. If the prototype fails, the fallback is a separate three.js view. |
| API | **Node + Hono** | Search ("who drops X?"), mob, item and NPC cards, user points and routes, route calculation |
| Web server | **Caddy** | Serves the built web app, the static tiles and 3D assets (`/tiles/*`), and proxies the API (`/api/*`) |

## Data & storage
- **PostgreSQL 17 + PostGIS** (`postgis/postgis` image) is the single database for all content:
  - zones and the coordinate transforms;
  - NPCs and mobs, spawns, drops, items, quests, objects and gathering nodes;
  - transports (flights, boats, zeppelins);
  - user points, routes and, later, guides.
- Tile images and 3D assets live as plain files in the Docker volume `wowmap-tiles`, not in the database:
  `terrain/{mapId}/{z}/{x}/{y}.webp`, `worldmap/...` and `3d/{mapId}/{x}_{y}.*`. Caddy serves them as they are.
- SQLite was explicitly rejected by the owner.
- At runtime nothing is fetched from outside. Content gets in only through the importer.

## Runtime (Docker Compose, local)
| Service | Image / tech | Role | Local port |
|---|---|---|---|
| `db` | postgis/postgis (Postgres 17) | App database, volume `wowmap-pg` | `127.0.0.1:5433` |
| `api` | Node + Hono | API and routing | `127.0.0.1:3102` |
| `web` | Caddy + the built Svelte app | The UI (what the owner opens), plus the static files from volume `wowmap-tiles` (mounted read-only) | **`127.0.0.1:3100`** |
| `importer` | Python + uv, one-shot | Mounts the WoW install **read-only**, extracts the data and loads `db` and `wowmap-tiles` | — |

Port 3000 is taken on this machine (`cobranza-app`), so this project stays in the 3100 range and 5433.

## Importer & data sources (read-only)
- **Client:** `G:\BattleNet\World of Warcraft\_forever_` (product `wowf`, build 1.60.1.71139 on 2026-11-28). The
  importer reads it with **our own Python package `wowread`**. It is written from scratch from the public format docs
  (wowdev.wiki: CASC, BLP, DB2, ADT, WMO), with one clean module per format and its own tests. It copies no code from
  OpenMap or any other addon or tool. File names come from the community listfile, which is downloaded once into the
  importer cache and never committed. The reader gets:
  - the DB2 tables: maps, areas, taxi nodes and paths;
  - the minimap tiles (BLP), from which **pyvips** builds the WebP tile pyramid;
  - the ADT terrain (heights, holes, water), plus `_lod.adt` for the light 3D mesh;
  - the WMO buildings. The importer uses the client's own LOD2 or LOD3 groups where they exist, and simplifies the
    rest with **gltfpack / meshoptimizer**.

  **wow.export is not used by the importer.** It is a GUI-only app with no CLI, so it can't run in Docker. It stays
  useful by hand, to inspect assets.
- **Addons:**
  - QuestieDB (Forever): NPCs, mobs, objects, items and drops, without drop rates. It uses a custom compressed format
    that needs a decoder.
  - GatherMate2_Data/forever: herbs and mining only.
  - OpenMap is a **data reference only**, and none of its code is used:
    - point references: service and POI positions and the 5 hand-written boat and zeppelin crossings, used to fill
      and cross-check our own data;
    - **pin icons**: OpenMap's mapping from point type to icon. The icon textures it uses are the game's own
      (`Interface\Minimap\Tracking\*`, `ObjectIcons`) plus a few TGA/BLP files in its `Media/`. The importer
      converts them to PNG with `wowread`.

    Flight paths come from the client's own DB2 tables, not from OpenMap.
  - SimpleRoutes.
- **The owner's SavedVariables:** GatherMate2, Questie and SimpleRoutes.
- **Routing:** our own navmesh with **Recast/Detour** (a Node/WASM port under MIT). It is built from terrain first and
  from low-poly buildings later, then combined with the transport edges (flights, boats, zeppelins). The API computes
  routes. pgRouting was rejected: it is a poor fit for navmesh pathing.

## Observability
- **OpenTelemetry** with W3C Trace Context. The `traceparent` header flows web → api → db, and the importer runs
  carry a trace too.
- Structured JSON logs with levels. Each operation logs its start, end and duration. Errors are logged with their stack
  and context, and no `catch` drops an error without logging it.
- No secrets or personal data go into logs (for example, account folder names in SavedVariables paths are redacted).

## Notable tradeoffs
- **Webapp over a desktop app:** the mature map and 3D libraries live in the browser. A WinUI 3 + WebView2 shell
  (single `.exe`) can wrap it later without a rewrite.
- **MapLibre GL over Leaflet** (decided 2026-11-29, after the first real run): Leaflet's wheel zoom jumps one level
  at a time and moves DOM images without the GPU. The owner found it not smooth or fast enough. MapLibre draws on the
  GPU, like Google Maps. The flat WoW grid maps onto the XYZ tile scheme as is (z0 = the whole 64 × 64 ADT grid), so
  the importer and the tiles don't change. three.js still covers the 3D view.
- **Postgres in Docker over embedded files:** this is what the owner asked for. PostGIS gives viewport and zone queries
  over hundreds of thousands of points.
- **Our own data over wowforevermap's:** that site says its data comes from private Classic servers and is not accurate
  for Forever.
- **Terrain-only routes first:** they handle slopes (about 50° max), water and cliffs, but can cut through city walls,
  bridges and caves. Adding low-poly buildings to the navmesh fixes this without a rewrite.
- **Static tile files over PMTiles + Martin** (decided 2026-11-29): one service less, nothing has to translate a
  format for the map engine, the files can be inspected by hand, and the 3D assets are served the same way. The cost is many
  small files in the volume, which is not a real problem.
- **Pins load per layer and are clustered in the browser** (decided 2026-11-29): switching a layer on fetches every
  point of that layer for the current map in one compressed response (`GET /api/layers/{layer}?map={mapId}`), and
  MapLibre's GeoJSON clustering groups them on the GPU client side. Panning needs no further requests and the clusters
  never break at screen edges. The alternatives were rejected: per-viewport queries wait on every pan, and vector tiles
  need Martin again.
- **Our own client reader over reusing OpenMap's `casc.py`** (decided 2026-11-29): the owner wants one coherent
  codebase, not a patchwork of borrowed pieces. Other tools are only consulted to cross-check formats.
- **Client LODs where they exist, gltfpack for the rest** (researched 2026-11-29, see
  `.me/research/lod-buildings/findings.md`):
  - Only about 10% of WMO groups ship LOD versions, and the big cities (Stormwind, Ironforge, Orgrimmar) have none, so
    our simplify step stays.
  - Terrain does ship a light `_lod.adt` mesh for every tile.
- **Low-poly buildings (`WMB2`) with compact WebP textures:** buildings use `MOTV` UVs and `/tiles/3d/tex/{fdid}.webp` (256px max WebP) batched into `WMB2` tiles, while keeping each material's per-vertex mean RGB as an instant fallback. A full-detail building can weigh 27 MB on wowforevermap; ours stay light and also feed the navmesh.

## Open decisions (resolve in the change that needs them)
- None right now. A, B and C were decided on 2026-11-29.

## Conventions
- **English** for everything in the repo: code, file names, comments, logs, docs, commits and `mise` tasks.
- The UI is **i18n es + en**: no hardcoded visible text, and every key gets both translations in the same change.
  Spanish is neutral, with no voseo.
- Selectors or lists with more than 6 items get a search box that matches both Spanish and English names.
- `mise.toml` pins the tools and holds the tasks (`up`, `down`, `logs`, `import`, `dev`, `check`, `test`). CI uses
  `jdx/mise-action` in `.github/workflows/ci.yml` (check `ci`: asset/session guard, `mise run check`, `mise run test`)
  with weekly `.github/dependabot.yml` updates. `main` is protected by a ruleset requiring PRs, the `ci` check,
  linear squash history, and auto-deleted head branches.
- **Unit tests** cover the importer's format parsing and data math, the API services and the web's pure map math and
  i18n completeness. They are fast and offline, and they use synthetic fixtures built in code, never game files.
  `mise run test` runs them all.
- Commits follow Conventional Commits. Each roadmap item gets its own branch and SDD change.
