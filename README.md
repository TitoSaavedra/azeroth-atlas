# azeroth-atlas

A standalone local map app (`wow-map`) for **WoW Forever**. It reads the local client (read-only), builds the map tiles and stores the metadata in Postgres. Everything runs on your machine.

The MapLibre GL JS / WebGL2 frontend is archived (tag `archive/webgl-renderer`, branch `feat/foliage-impostor-lod`). This branch removes it ahead of a new WebGPU renderer, so there is no map UI here until that renderer lands.

## Requirements
- [mise](https://mise.jdx.dev) (installs Node, pnpm, Python and uv)
- Docker with Compose
- The WoW Forever install (`_forever_`, for the importer only)

## Game assets & contributing (WoW Forever only)
- Contributors must extract their own local assets **exclusively** from a **WoW Forever (`_forever_`)** installation (mounted/read-only).
- **Never** use, mix, or submit assets, coordinates, or data from any other WoW client version (Retail, Era, TBC, WotLK, Cataclysm, etc.).
- Imported Blizzard and addon data stays local on your machine and is **never** committed or published to the repository.

## Quick start
```sh
mise install          # tool versions from mise.toml
mise run install      # JavaScript workspace dependencies (api)
mise run up           # db, api and logs in Docker (waits for the healthchecks)
mise run import       # one-shot: builds the Eastern Kingdoms terrain tiles
```

The API answers on http://127.0.0.1:3102 (`/api/health`). Other local URLs are listed in `docs/urls.md`.

## Other tasks
| Task | What it does |
|---|---|
| `mise run down` | Stops the stack, keeps the volumes |
| `mise run logs` | Follows the logs of the services |
| `mise run check` | Typecheck the API (`tsc`) |
| `mise run test` | Importer tests (pytest) and API tests (vitest) |
| `mise run check-specs` | Verifies the SDD specs |
| `mise run annotations` | Prints the open review annotations from the API |
| `mise run logs:viewer` | Serves the import log viewer at http://127.0.0.1:5175 |

Ports on 127.0.0.1: API `3102`, Postgres `5433`, log viewer `5175`. Configuration lives in `.env` (optional, see
`.env.example`).

## Layout
- `api/`: Node, Hono and TypeScript. Applies `db/migrations` at startup and serves `/api/health`, `/api/maps` and `/api/annotations`.
- `db/migrations/`: SQL migrations, applied in order by the API.
- `importer/`: the `wowmap-import` tool (Python).
- `tools/log-viewer/`: the import log viewer (Node, no dependencies).
- `web/` (archived): the MapLibre GL JS / Svelte frontend, removed from this branch. It lives on in tag `archive/webgl-renderer`.
