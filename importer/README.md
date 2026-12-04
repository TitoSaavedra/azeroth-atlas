# wowmap-importer

One-shot importer for wow-map. It reads the local WoW client **read-only** with `wowread` (our own CASC, BLTE,
root, encoding and WDT readers, written from the public wowdev.wiki docs) and writes:

- the world tile pyramid under `TILES_DIR/world/<z>/<x>/<y>.webp` (512 px WebP, zoom 7 down to 0). Every map sits on one
  128 × 128 ADT grid, placed by the layout table in `src/wowmap_import/world.py` (Kalimdor west, the Eastern Kingdoms
  east, a sea gap between them). Zoom 7 is one tile per ADT, zoom 0 is the whole world;
- the water of each ADT made transparent in its zoom-7 tile, from the `MH2O` liquid chunk, with a soft edge. Magma and
  slime stay opaque (see `src/wowmap_import/liquid.py`), so the animated sea under the tiles shows through;
- the `maps` row of each map (build, zoom range, ADT bounds, world offsets, import time). The row is only written when
  every tile succeeded, and the `maps` table must already exist (the API applies `db/migrations` at startup).

An import rewrites the zoom-7 tiles of the map and then rebuilds only their ancestors, reading the other map's tiles
from disk, so one continent can be re-imported without losing the other. The old per-map `terrain/` folder is deleted
after a successful run.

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
uv run wowmap-import terrain --all

# One map only (0 = Eastern Kingdoms, 1 = Kalimdor).
uv run wowmap-import terrain --map-id 1

# Without Postgres: write the tiles only.
uv run wowmap-import terrain --all --no-db
```

| Variable | Meaning |
|---|---|
| `WOW_ROOT` | WoW install folder. Mounted read-only, never written. |
| `WOW_PRODUCT` | Product row in `.build.info` (default `wowf`). |
| `TILES_DIR` | Output root for the tile volume. |
| `CACHE_DIR` | Cache for the community listfile (downloaded once). |
| `DATABASE_URL` | Postgres connection string. Not needed with `--no-db`. |

Map 0 is `azeroth` (Eastern Kingdoms) and map 1 is `kalimdor` (Kalimdor). The known maps are in
`src/wowmap_import/maps.py`, and their world offsets in `src/wowmap_import/world.py`.

## Docker

```sh
docker build -t wowmap-importer importer
docker run --rm \
  -v "G:/BattleNet/World of Warcraft:/wow:ro" \
  -v wowmap-tiles:/tiles \
  -v wowmap-cache:/cache \
  -e DATABASE_URL=... \
  wowmap-importer terrain --all
```

The image runs `wowmap-import` as its entrypoint, with `/wow` (read-only), `/tiles` and `/cache` as mount points.

## Layout

- `src/wowread/`: one module per format (`buildinfo`, `config`, `blte`, `index`, `archive`, `encoding`, `root`,
  `storage`, `listfile`, `wdt`, `blp`, `adt`). It does not log, read the environment or touch the database.
- `src/wowmap_import/`: the CLI, settings, telemetry, the world layout, the liquid transparency, tile math, the process
  pool, the pyramid, the `maps` upsert and the terrain orchestration.
