# Local URLs (while building)

Everything binds to `127.0.0.1`. Ports are fixed; if a command is not running, its URL returns a connection error.

| Service | URL | Docker | Start it with |
|---|---|---|---|
| API (Hono) | http://127.0.0.1:3102 | yes (`api`) | `mise run up` |
| API health | http://127.0.0.1:3102/api/health | yes (`api`) | `mise run up` |
| Open annotations | http://127.0.0.1:3102/api/annotations?status=open | yes (`api`) | `mise run up` |
| Postgres / PostGIS | `127.0.0.1:5433` | yes (`db`) | `mise run up` |
| Importer (one-shot) | — | yes (`--profile import`) | `mise run import` |
| Log viewer | http://127.0.0.1:5175 | yes (`logs`) | `mise run logs:viewer` |

## Removed with the archived frontend

The map app was removed with the MapLibre GL JS / WebGL2 frontend (tag `archive/webgl-renderer`). These URLs are gone
until the new WebGPU renderer defines its own:

- Map app (Caddy + Svelte) at `http://127.0.0.1:3100` (`web`).
- Vite dev server at `http://127.0.0.1:5173` and the impostor spike page at `http://127.0.0.1:5173/spike/impostor.html`.
- Foliage index `http://127.0.0.1:3100/tiles/foliage/index.json`, buildings index `http://127.0.0.1:3100/tiles/3d/index.json`
  and world tiles `http://127.0.0.1:3100/tiles/world/{z}/{x}/{y}.webp`, which were served from the tile volume by `web`.

## Useful local paths

- Import logs: `.me/logs/*.log` (gitignored). The viewer lists them; `node tools/log-viewer/cli.mjs files`.
- App data (read-only from the client): `G:\BattleNet\World of Warcraft\_forever_`.
- Tile volume: `wowmap_wowmap-tiles` (written by the importer; no service serves it on this branch).

## Notes

- The Options menu's Development section (links to these URLs) and the loading-chunks overlay were part of the archived
  frontend and went with it.
- The log viewer polls every 700 ms and the file list every 5 s; no F5 needed. `Pausar` freezes it and `Limpiar`
  returns to the live tail.
- Nothing is exposed outside the loopback interface.
