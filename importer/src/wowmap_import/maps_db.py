"""Upsert of the `maps` row (table created by the API's migration db/migrations/001_maps.sql)."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

import psycopg

from .tiles import MAX_ZOOM, MIN_ZOOM, TILE_SIZE
from .world import LAYOUT, Placement, display_baseline_z

UPSERT_SQL = """
INSERT INTO maps (
    id, internal_name, build, min_zoom, max_zoom, tile_size,
    adt_min_x, adt_max_x, adt_min_y, adt_max_y, world_x, world_y, display_baseline_z, imported_at
) VALUES (
    %(id)s, %(internal_name)s, %(build)s, %(min_zoom)s, %(max_zoom)s, %(tile_size)s,
    %(adt_min_x)s, %(adt_max_x)s, %(adt_min_y)s, %(adt_max_y)s, %(world_x)s, %(world_y)s, %(display_baseline_z)s, now()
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
    display_baseline_z = EXCLUDED.display_baseline_z,
    imported_at = now()
"""

_CHECK_DISPLAY_BASELINE_COLUMN_SQL = """
SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'maps'
      AND column_name = 'display_baseline_z'
)
"""

_UPDATE_DISPLAY_BASELINE_SQL = (
    "UPDATE maps SET display_baseline_z = %s WHERE id = %s AND display_baseline_z IS DISTINCT FROM %s"
)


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
        world_y: Offset of the map's ADT (0, 0) on the world grid.
        display_baseline_z: Display altitude baseline in yards subtracted when baking terrain and overlays."""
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
    display_baseline_z: float


def map_row(
    placement: Placement,
    internal_name: str,
    build: str,
    bounds: tuple[int, int, int, int] | None,
) -> MapRow:
    """Build a :class:`MapRow` from a layout placement, map metadata, and optional ADT bounds.

    Args:
        placement: World layout placement supplying `map_id`, `world_x`, `world_y`, and `display_baseline_z`.
        internal_name: Internal map name, for example `azeroth`.
        build: Client build string.
        bounds: Inclusive ADT bounds `(min_x, max_x, min_y, max_y)`, or `None` to store all zeroes.

    Returns:
        Populated :class:`MapRow` ready for :func:`upsert_map`.
    """
    min_x, max_x, min_y, max_y = bounds or (0, 0, 0, 0)
    return MapRow(
        id=placement.map_id,
        internal_name=internal_name,
        build=build,
        min_zoom=MIN_ZOOM,
        max_zoom=MAX_ZOOM,
        tile_size=TILE_SIZE,
        adt_min_x=min_x,
        adt_max_x=max_x,
        adt_min_y=min_y,
        adt_max_y=max_y,
        world_x=placement.world_x,
        world_y=placement.world_y,
        display_baseline_z=display_baseline_z(placement),
    )


def require_display_baseline_column(conn: psycopg.Connection[Any]) -> None:
    """Verify migration 008 (`maps.display_baseline_z`) is applied before writing.

    Args:
        conn: Open Postgres connection.

    Raises:
        MigrationMissingError: If `public.maps` lacks the `display_baseline_z` column.
    """
    with conn.cursor() as cur:
        cur.execute(_CHECK_DISPLAY_BASELINE_COLUMN_SQL)
        row = cur.fetchone()
    if row is None or not row[0]:
        raise MigrationMissingError(
            "column maps.display_baseline_z does not exist: run `mise run up` first so the API applies db/migrations"
        )


def sync_display_baselines(conn: psycopg.Connection[Any], *, _check_migration: bool = True) -> int:
    """Set `maps.display_baseline_z` from `LAYOUT` on every existing `maps` row whose value differs.

    Absent `maps` rows are never inserted. Uses `IS DISTINCT FROM` with bound parameters so a second
    run changes 0 rows.

    Args:
        conn: Open Postgres connection (uses the caller's transaction).
        _check_migration: Whether to verify `maps.display_baseline_z` exists before issuing updates.

    Returns:
        Number of `maps` rows updated.

    Raises:
        MigrationMissingError: If `maps.display_baseline_z` does not exist.
        psycopg.Error: If an update statement fails.
    """
    if _check_migration:
        require_display_baseline_column(conn)
    updated = 0
    with conn.cursor() as cur:
        for placement in LAYOUT:
            baseline = display_baseline_z(placement)
            cur.execute(_UPDATE_DISPLAY_BASELINE_SQL, (baseline, placement.map_id, baseline))
            updated += cur.rowcount
    return updated


def upsert_map(database_url: str, row: MapRow) -> None:
    """Insert the `maps` row of a map, or update it when it exists. The connection string is never logged.

    Args:
        database_url: Postgres connection string.
        row: The row to write.

    Raises:
        MigrationMissingError: If the `maps` table or its `display_baseline_z` column does not exist.
        psycopg.Error: If the connection or the statement fails."""
    with psycopg.connect(database_url, connect_timeout=10) as connection:
        exists = connection.execute("SELECT to_regclass('public.maps') IS NOT NULL").fetchone()
        if exists is None or not exists[0]:
            raise MigrationMissingError(
                "table public.maps does not exist: run `mise run up` first so the API applies db/migrations"
            )
        require_display_baseline_column(connection)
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
