"""Unit tests for `maps_db` (`map_row`, `UPSERT_SQL`, `upsert_map`, `sync_display_baselines`) and DEM baseline parity."""

from __future__ import annotations

from dataclasses import asdict
from pathlib import Path
from typing import Any
from unittest.mock import patch

import numpy as np
from PIL import Image
import pytest
from test_dem import _synthetic_root_adt

from wowmap_import.dem import decode_terrain_rgb, encode_dem_adt
from wowmap_import.maps_db import (
    UPSERT_SQL,
    MapRow,
    MigrationMissingError,
    map_row,
    sync_display_baselines,
    upsert_map,
)
from wowmap_import.tiles import MAX_ZOOM, MIN_ZOOM, TILE_SIZE
from wowmap_import.world import LAYOUT, Placement, display_baseline_z, placement_of


class _FakeMapsTableCursor:
    """In-memory cursor backing `maps` table checks and `display_baseline_z` updates."""

    def __init__(self, conn: _FakeMapsConnection) -> None:
        """Bind the cursor to its parent fake connection.

        Args:
            conn: Parent fake connection holding in-memory table state.
        """
        self._conn = conn
        self._last_row: tuple[Any, ...] | None = None
        self.rowcount: int = 0

    def __enter__(self) -> _FakeMapsTableCursor:
        """Enter cursor context manager.

        Returns:
            Self.
        """
        return self

    def __exit__(self, *_args: object) -> None:
        """Exit cursor context manager."""

    def execute(self, sql: str, params: Any = None) -> _FakeMapsTableCursor:
        """Record and simulate one SQL statement against the in-memory `maps` table.

        Args:
            sql: SQL statement text.
            params: Bound positional or named parameters.

        Returns:
            Self.
        """
        self._conn.executed.append((sql, params))
        normalized = " ".join(sql.split())
        if "to_regclass('public.maps')" in normalized:
            self._last_row = (self._conn.table_exists,)
            self.rowcount = 1
            return self
        if "information_schema.columns" in normalized and "display_baseline_z" in normalized:
            self._last_row = (self._conn.column_exists,)
            self.rowcount = 1
            return self
        if normalized.startswith("UPDATE maps SET display_baseline_z = %s"):
            assert isinstance(params, tuple) and len(params) == 3
            new_val, map_id, distinct_val = params
            assert new_val == distinct_val
            if map_id in self._conn.rows and self._conn.rows[map_id] != distinct_val:
                self._conn.rows[map_id] = new_val
                self.rowcount = 1
            else:
                self.rowcount = 0
            return self
        if normalized.startswith("INSERT INTO maps"):
            assert isinstance(params, dict)
            self._conn.rows[params["id"]] = params["display_baseline_z"]
            self.rowcount = 1
            return self
        raise AssertionError(f"Unexpected SQL in fake maps connection: {sql}")

    def fetchone(self) -> tuple[Any, ...] | None:
        """Return the single row produced by the last `execute` call.

        Returns:
            Tuple row or `None`.
        """
        return self._last_row


class _FakeMapsConnection:
    """In-memory boundary fake for a psycopg connection touching `maps`."""

    def __init__(
        self,
        *,
        rows: dict[int, float | None] | None = None,
        table_exists: bool = True,
        column_exists: bool = True,
    ) -> None:
        """Initialize the fake connection state.

        Args:
            rows: Initial mapping of `map_id -> display_baseline_z` present in `maps`.
            table_exists: Whether `public.maps` exists.
            column_exists: Whether `maps.display_baseline_z` exists.
        """
        self.rows: dict[int, float | None] = dict(rows) if rows is not None else {}
        self.table_exists = table_exists
        self.column_exists = column_exists
        self.executed: list[tuple[str, Any]] = []

    def __enter__(self) -> _FakeMapsConnection:
        """Enter connection context manager.

        Returns:
            Self.
        """
        return self

    def __exit__(self, *_args: object) -> None:
        """Exit connection context manager."""

    def cursor(self) -> _FakeMapsTableCursor:
        """Return a new cursor bound to this connection.

        Returns:
            Fake cursor.
        """
        return _FakeMapsTableCursor(self)

    def execute(self, sql: str, params: Any = None) -> _FakeMapsTableCursor:
        """Execute a statement directly on the connection, matching psycopg's API.

        Args:
            sql: SQL statement text.
            params: Bound parameters.

        Returns:
            Executed cursor.
        """
        cur = _FakeMapsTableCursor(self)
        return cur.execute(sql, params)


@pytest.mark.parametrize("placement", LAYOUT, ids=[f"map_{p.map_id}" for p in LAYOUT])
def test_map_row_and_dem_bake_share_display_baseline_for_every_layout_placement(
    placement: Placement, tmp_path: Path
) -> None:
    """Every `LAYOUT` placement yields matching `map_row.display_baseline_z`, `display_baseline_z()`, and DEM shift."""
    expected_baseline = float(placement.min_terrain_z or 0.0)
    assert display_baseline_z(placement) == expected_baseline

    row = map_row(placement, f"map_{placement.map_id}", "1.60.1.71139", (1, 2, 3, 4))
    assert row == MapRow(
        id=placement.map_id,
        internal_name=f"map_{placement.map_id}",
        build="1.60.1.71139",
        min_zoom=MIN_ZOOM,
        max_zoom=MAX_ZOOM,
        tile_size=TILE_SIZE,
        adt_min_x=1,
        adt_max_x=2,
        adt_min_y=3,
        adt_max_y=4,
        world_x=placement.world_x,
        world_y=placement.world_y,
        display_baseline_z=expected_baseline,
    )

    known_height = 350.0
    root_bytes = _synthetic_root_adt(default_base_z=known_height)
    dem_path = tmp_path / f"dem_{placement.map_id}.png"
    encode_dem_adt(root_bytes, str(dem_path), min_terrain_z=placement.min_terrain_z)
    rgb = np.asarray(Image.open(dem_path), dtype=np.uint8)
    decoded = decode_terrain_rgb(rgb)
    assert float(decoded[0, 0]) == pytest.approx(known_height - display_baseline_z(placement), abs=0.1)


def test_map_row_with_none_bounds_defaults_to_zeroes() -> None:
    """`map_row` with `bounds=None` stores `(0, 0, 0, 0)` for the ADT bounds."""
    placement = placement_of(0)
    row = map_row(placement, "azeroth", "1.60.1.71139", None)
    assert (row.adt_min_x, row.adt_max_x, row.adt_min_y, row.adt_max_y) == (0, 0, 0, 0)
    assert row.display_baseline_z == 0.0


def test_upsert_sql_and_upsert_map_write_display_baseline_z() -> None:
    """`UPSERT_SQL` writes `display_baseline_z` on insert and conflict update, and `upsert_map` passes it."""
    assert "display_baseline_z" in UPSERT_SQL
    assert "%(display_baseline_z)s" in UPSERT_SQL
    assert "display_baseline_z = EXCLUDED.display_baseline_z" in UPSERT_SQL

    row = map_row(placement_of(2991), "zephras", "1.60.1.71139", (25, 33, 22, 29))
    fake_conn = _FakeMapsConnection()
    with patch("wowmap_import.maps_db.psycopg.connect", return_value=fake_conn):
        upsert_map("postgresql://test", row)

    assert fake_conn.rows[2991] == 200.0
    insert_calls = [(sql, params) for sql, params in fake_conn.executed if "INSERT INTO maps" in sql]
    assert len(insert_calls) == 1
    assert insert_calls[0][1] == asdict(row)


def test_upsert_map_raises_migration_missing_when_column_absent_and_writes_nothing() -> None:
    """`upsert_map` raises `MigrationMissingError` before inserting when migration 008 is not applied."""
    row = map_row(placement_of(2991), "zephras", "1.60.1.71139", (25, 33, 22, 29))
    fake_conn = _FakeMapsConnection(table_exists=True, column_exists=False)
    with patch("wowmap_import.maps_db.psycopg.connect", return_value=fake_conn):
        with pytest.raises(MigrationMissingError, match="column maps.display_baseline_z does not exist"):
            upsert_map("postgresql://test", row)

    assert fake_conn.rows == {}
    assert not any("INSERT INTO maps" in sql for sql, _ in fake_conn.executed)


def test_sync_display_baselines_updates_present_skips_absent_and_is_idempotent() -> None:
    """Present rows are updated with bound parameters, absent rows are never inserted, and a second run returns 0."""
    # Map 0 and map 2991 exist with NULL baselines; map 1 is absent from `maps`.
    fake_conn = _FakeMapsConnection(rows={0: None, 2991: None})

    changed_first = sync_display_baselines(fake_conn)
    assert changed_first == 2
    assert fake_conn.rows == {0: 0.0, 2991: 200.0}
    assert 1 not in fake_conn.rows

    update_calls = [(sql, params) for sql, params in fake_conn.executed if sql.strip().startswith("UPDATE maps")]
    assert len(update_calls) == len(LAYOUT)
    for sql, params in update_calls:
        assert "%s" in sql
        assert "IS DISTINCT FROM" in sql
        assert isinstance(params, tuple) and len(params) == 3

    changed_second = sync_display_baselines(fake_conn)
    assert changed_second == 0


def test_sync_display_baselines_missing_column_raises_and_writes_nothing() -> None:
    """Missing `maps.display_baseline_z` raises `MigrationMissingError` and issues no `UPDATE`."""
    fake_conn = _FakeMapsConnection(rows={0: None, 2991: None}, column_exists=False)

    with pytest.raises(MigrationMissingError, match="column maps.display_baseline_z does not exist"):
        sync_display_baselines(fake_conn)

    assert fake_conn.rows == {0: None, 2991: None}
    assert not any(sql.strip().startswith("UPDATE") for sql, _ in fake_conn.executed)
