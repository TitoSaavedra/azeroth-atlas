# wowmap-importer

One-shot importer for wow-map. It reads the local WoW client **read-only** with `wowread` (our own CASC, BLTE,
root, encoding and WDT readers, written from the public wowdev.wiki docs) and writes:

- the terrain tile pyramid under `TILES_DIR/terrain/<map>/<z>/<x>/<y>.webp` (512 px WebP, zoom 6 down to 0; zoom 6
  has one tile per ADT, zoom 0 is the whole continent);
- the `maps` row for the map (build, zoom range, ADT bounds, import time). The row is only written when every tile
  succeeded, and the `maps` table must already exist (the API applies `db/migrations/001_maps.sql` at startup).

Every run logs JSON lines with `trace_id` and `span_id` (one root span per run, one child span per step).

## Run locally

Requires [uv](https://docs.astral.sh/uv/) (or `mise run` once the repo `mise.toml` tasks exist).

```sh
cd importer
uv sync

WOW_ROOT="G:/BattleNet/World of Warcraft" \
WOW_PRODUCT=wowf \
TILES_DIR=/path/to/scratch/tiles \
CACHE_DIR=/path/to/scratch/cache \
DATABASE_URL=postgresql://wowmap:wowmap@127.0.0.1:5433/wowmap \
uv run wowmap-import terrain --map-id 0

# Without Postgres: write the tiles only.
uv run wowmap-import terrain --map-id 0 --no-db
```

| Variable | Meaning |
|---|---|
| `WOW_ROOT` | WoW install folder. Mounted read-only, never written. |
| `WOW_PRODUCT` | Product row in `.build.info` (default `wowf`). |
| `TILES_DIR` | Output root for the tile volume. |
| `CACHE_DIR` | Cache for the community listfile (downloaded once). |
| `DATABASE_URL` | Postgres connection string. Not needed with `--no-db`. |

Map 0 is `azeroth` (Eastern Kingdoms). The known maps are in `src/wowmap_import/maps.py`.

## Docker

```sh
docker build -t wowmap-importer importer
docker run --rm \
  -v "G:/BattleNet/World of Warcraft:/wow:ro" \
  -v wowmap-tiles:/tiles \
  -v wowmap-cache:/cache \
  -e DATABASE_URL=... \
  wowmap-importer terrain --map-id 0
```

The image runs `wowmap-import` as its entrypoint, with `/wow` (read-only), `/tiles` and `/cache` as mount points.

## Layout

- `src/wowread/`: one module per format (`buildinfo`, `config`, `blte`, `index`, `archive`, `encoding`, `root`,
  `storage`, `listfile`, `wdt`, `blp`). It does not log, read the environment or touch the database.
- `src/wowmap_import/`: the CLI, settings, telemetry, tile math, the process pool, the pyramid, the `maps` upsert and
  the terrain orchestration.
