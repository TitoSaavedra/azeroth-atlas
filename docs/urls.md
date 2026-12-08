# Local URLs (while building)

Everything binds to `127.0.0.1`. Ports are fixed; if a command is not running, its URL returns a connection error.

| Service | URL | Docker | Start it with |
|---|---|---|---|
| Map app (Caddy + Svelte) | http://127.0.0.1:3100 | yes (`web`) | `mise run up` |
| API (Hono) | http://127.0.0.1:3102 | yes (`api`) | `mise run up` |
| API health | http://127.0.0.1:3102/api/health | yes (`api`) | `mise run up` |
| Open annotations | http://127.0.0.1:3102/api/annotations?status=open | yes (`api`) | `mise run up` |
| Postgres / PostGIS | `127.0.0.1:5433` | yes (`db`) | `mise run up` |
| Importer (one-shot) | — | yes (`--profile import`) | `mise run import` |
| Log viewer | http://127.0.0.1:5175 | yes (`logs`) | `mise run logs:viewer` |
| Vite dev server (HMR) | http://127.0.0.1:5173 | no (host `pnpm`) | `mise run dev` |
| Impostor spike page | http://127.0.0.1:5173/spike/impostor.html | no (dev) | `mise run dev` + a spike bake |
| Foliage index | http://127.0.0.1:3100/tiles/foliage/index.json | yes (`web` + `wowmap-tiles`) | `mise run up` + a foliage bake |
| Buildings index | http://127.0.0.1:3100/tiles/3d/index.json | yes (`web` + `wowmap-tiles`) | `mise run up` + `buildings --all` |
| World tiles | http://127.0.0.1:3100/tiles/world/{z}/{x}/{y}.webp | yes (`web`) | `mise run up` |

## Useful local paths

- Import logs: `.me/logs/*.log` (gitignored). The viewer lists them; `node tools/log-viewer/cli.mjs files`.
- App data (read-only from the client): `G:\BattleNet\World of Warcraft\_forever_`.
- Tile volume: `wowmap_wowmap-tiles` (mounted at `/srv/tiles` in `web`).

## In the app

The Options menu (`Opciones`) has a **Desarrollo / Development** section with links to the local URLs above
(map app, Vite dev, log viewer, API health, open annotations, impostor spike, foliage and buildings indexes), built
from the current hostname. It is visible in every build, including the Docker bundle at `3100`: the app is local-only
and bound to loopback. Links to services that are not running return a connection error.

The same section has a **Show loading chunks** / **Mostrar chunks en carga** toggle (off by default, kept in the
browser). When it is on, the map outlines the building chunks and foliage tiles in view, coloured by their loading
state, and a counter box at the bottom-left shows the counts, the foliage VRAM and the requests in flight.

## Notes

- The map app at `3100` serves the built bundle; the Vite server at `5173` serves the same app with HMR and proxies
  `/api` and `/tiles` to `3102`/`3100`.
- The log viewer polls every 700 ms and the file list every 5 s; no F5 needed. `Pausar` freezes it and `Limpiar`
  returns to the live tail.
- The dev-only `window.__wowmap` handle exists only in the Vite build (`import.meta.env.DEV`).
- Nothing is exposed outside the loopback interface.
