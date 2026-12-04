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
    """Raised when the `maps` table does not exist, so the API has not applied its migrations yet."""


@dataclass(frozen=True, slots=True)
class MapRow:
    """One row of the `maps` table, as the importer writes it.

    Attributes:
        id: Map id.
        internal_name: Internal name, for example `azeroth`.
        build: Client build the row was read from.
        min_zoom: Lowest tile zoom of the world pyramid.
        max_zoom: Highest tile zoom of the world pyramid.
        tile_size: Tile side in pixels.
        adt_min_x: Smallest ADT column of the map.
        adt_max_x: Largest ADT column of the map.
        adt_min_y: Smallest ADT row of the map.
        adt_max_y: Largest ADT row of the map.
        world_x: Offset of the map's ADT (0, 0) on the world grid.
        world_y: Offset of the map's ADT (0, 0) on the world grid."""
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
    """Insert the `maps` row of a map, or update it when it exists. The connection string is never logged.

    Args:
        database_url: Postgres connection string.
        row: The row to write.

    Raises:
        MigrationMissingError: If the `maps` table does not exist.
        psycopg.Error: If the connection or the statement fails."""
    with psycopg.connect(database_url, connect_timeout=10) as connection:
        exists = connection.execute("SELECT to_regclass('public.maps') IS NOT NULL").fetchone()
        if exists is None or not exists[0]:
            raise MigrationMissingError(
                "table public.maps does not exist: run `mise run up` first so the API applies db/migrations"
            )
        connection.execute(UPSERT_SQL, asdict(row))


def touch_map_imported_at(database_url: str, map_id: int) -> bool:
    """Bump `imported_at = now()` on an existing `maps` row to invalidate browser cache-busting `?v=`.

    If `map_id` has no row in `maps` yet, no row is inserted and False is returned. The connection string is never
    logged.

    Args:
        database_url: Postgres connection string.
        map_id: Map id whose `imported_at` timestamp should be refreshed.

    Returns:
        True when an existing row was updated, False when `map_id` is not present in `maps`.

    Raises:
        MigrationMissingError: If the `maps` table does not exist.
        psycopg.Error: If the connection or the statement fails."""
    with psycopg.connect(database_url, connect_timeout=10) as connection:
        exists = connection.execute("SELECT to_regclass('public.maps') IS NOT NULL").fetchone()
        if exists is None or not exists[0]:
            raise MigrationMissingError(
                "table public.maps does not exist: run `mise run up` first so the API applies db/migrations"
            )
        cursor = connection.execute("UPDATE maps SET imported_at = now() WHERE id = %s", (map_id,))
        return cursor.rowcount > 0
