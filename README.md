# azeroth-atlas

A standalone local map app (`wow-map`) for **WoW Forever**. It reads the local client (read-only), builds the map tiles, stores the metadata in Postgres and shows the map in the browser. Everything runs on your machine.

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
mise run install      # JavaScript workspace dependencies
mise run up           # db, api and web in Docker (waits for the healthchecks)
mise run import       # one-shot: builds the Eastern Kingdoms terrain tiles
```

Then open http://127.0.0.1:3100. Before the first import the app shows an empty state that tells you to run
`mise run import`.

## Other tasks
| Task | What it does |
|---|---|
| `mise run down` | Stops the stack, keeps the volumes |
| `mise run logs` | Follows the logs of the services |
| `mise run dev` | Vite dev server for the web app (proxies `/api` and `/tiles`) |
| `mise run check` | Typecheck the API and the web app |
| `mise run test` | Importer tests (Python) |
| `mise run check-specs` | Verifies the SDD specs |

Ports on 127.0.0.1: web `3100`, API `3102`, Postgres `5433`. Configuration lives in `.env` (optional, see
`.env.example`).

## Layout
- `api/`: Node, Hono and TypeScript. Applies `db/migrations` at startup and serves `/api/health` and `/api/maps`.
- `web/`: Vite, Svelte 5, TypeScript and MapLibre GL JS. The Terrain view and the es/en interface.
- `web/Caddyfile`: serves the web build, the tiles and the API proxy on port 3100.
- `db/migrations/`: SQL migrations, applied in order by the API.
- `importer/`: the `wowmap-import` tool (Python).
