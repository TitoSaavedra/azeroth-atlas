"""Upsert of the `maps` row (table created by the API's migration db/migrations/001_maps.sql)."""

from __future__ import annotations

from dataclasses import asdict, dataclass

import psycopg

UPSERT_SQL = """
INSERT INTO maps (
    id, internal_name, build, min_zoom, max_zoom, tile_size,
    adt_min_x, adt_max_x, adt_min_y, adt_max_y, world_x, world_y, imported_at
) VALUES (
    %(id)s, %(internal_name)s, %(build)s, %(min_zoom)s, %(max_zoom)s, %(tile_size)s,
    %(adt_min_x)s, %(adt_max_x)s, %(adt_min_y)s, %(adt_max_y)s, %(world_x)s, %(world_y)s, now()
)
ON CONFLICT (id) DO UPDATE SET
    internal_name = EXCLUDED.internal_name,
    build = EXCLUDED.build,
    min_zoom = EXCLUDED.min_zoom,
    max_zoom = EXCLUDED.max_zoom,
    tile_size = EXCLUDED.tile_size,
    adt_min_x = EXCLUDED.adt_min_x,
    adt_max_x = EXCLUDED.adt_max_x,
    adt_min_y = EXCLUDED.adt_min_y,
    adt_max_y = EXCLUDED.adt_max_y,
    world_x = EXCLUDED.world_x,
    world_y = EXCLUDED.world_y,
    imported_at = now()
"""


class MigrationMissingError(Exception):
    """The `maps` table does not exist yet, so the API has not applied its migrations."""


@dataclass(frozen=True, slots=True)
class MapRow:
    id: int
    internal_name: str
    build: str
    min_zoom: int
    max_zoom: int
    tile_size: int
    adt_min_x: int
    adt_max_x: int
    adt_min_y: int
    adt_max_y: int
    world_x: int
    world_y: int


def upsert_map(database_url: str, row: MapRow) -> None:
    """Insert or update the row for `row.id`. The connection string is never logged."""
    with psycopg.connect(database_url, connect_timeout=10) as connection:
        exists = connection.execute("SELECT to_regclass('public.maps') IS NOT NULL").fetchone()
        if exists is None or not exists[0]:
            raise MigrationMissingError(
                "table public.maps does not exist: run `mise run up` first so the API applies db/migrations"
            )
        connection.execute(UPSERT_SQL, asdict(row))
