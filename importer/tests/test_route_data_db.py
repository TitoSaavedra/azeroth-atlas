"""Unit tests for route-data index verification, coordinate inversion, innkeeper selection, and Postgres loading."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import random
import re
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from wowread.wmo import ADT_SIZE_YARDS

from wowmap_import import cli
from wowmap_import.coords import wow_to_lng_lat
from wowmap_import.maps_db import MigrationMissingError
from wowmap_import.npcs import NpcFlag, classify_npc
from wowmap_import.route_data_db import (
    AreaFileRef,
    FileRef,
    InnkeeperRow,
    RouteDataDbResult,
    RouteDataInvalidError,
    RouteDataMissingError,
    RouteIndex,
    build_snapshot_rows,
    lng_lat_to_client_xy,
    load_index,
    read_verified,
    replace_route_data,
    run,
    select_innkeepers,
    validate_snapshot,
)
from wowmap_import.world import LayoutError, placement_of

_GOLDEN_SNAPSHOT_PATH = Path(__file__).resolve().parents[2] / "crates/routedata/tests/fixtures/snapshot.example.json"
_HEX16_RE = re.compile(r"^[0-9a-f]{16}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


def _sha256(data: bytes) -> str:
    """Return the lowercase 64-hex SHA-256 digest of `data`."""
    return hashlib.sha256(data).hexdigest()


def _generation_for(
    snapshot_sha: str,
    areas: list[tuple[int, str]],
    curated_version: int = 1,
    curated_revision: int = 1,
) -> str:
    """Compute the canonical 16-hex generation id for synthetic test indexes."""
    lines = [
        "wowmap-route-generation 1\n",
        f"snapshot {snapshot_sha}\n",
    ]
    for map_id, area_sha in sorted(areas, key=lambda item: item[0]):
        lines.append(f"area {map_id} {area_sha}\n")
    lines.append(f"curated {curated_version} {curated_revision}\n")
    return _sha256("".join(lines).encode("ascii"))[:16]


def _write_valid_route_dir(
    route_dir: Path,
    snapshot_bytes: bytes,
    area_blobs: list[tuple[int, bytes, int]] | None = None,
    *,
    build: str = "0.0.0.00000",
    curated_version: int = 1,
    curated_revision: int = 1,
) -> dict[str, Any]:
    """Write a valid `route/v1/` directory tree and return the index JSON dict."""
    route_dir.mkdir(parents=True, exist_ok=True)
    snap_sha = _sha256(snapshot_bytes)
    snap_name = f"snapshot-{snap_sha[:16]}.json"
    (route_dir / snap_name).write_bytes(snapshot_bytes)

    areas_json: list[dict[str, Any]] = []
    area_pairs: list[tuple[int, str]] = []
    for map_id, blob, cells in area_blobs or []:
        area_sha = _sha256(blob)
        area_name = f"areas/{map_id}-{area_sha[:16]}.warg"
        area_path = route_dir / area_name
        area_path.parent.mkdir(parents=True, exist_ok=True)
        area_path.write_bytes(blob)
        areas_json.append(
            {
                "mapId": map_id,
                "file": area_name,
                "bytes": len(blob),
                "sha256": area_sha,
                "cells": cells,
            }
        )
        area_pairs.append((map_id, area_sha))

    index_doc: dict[str, Any] = {
        "version": 1,
        "format": "wowmap-route-data",
        "generation": _generation_for(snap_sha, area_pairs, curated_version, curated_revision),
        "build": build,
        "curatedVersion": curated_version,
        "curatedRevision": curated_revision,
        "snapshot": {
            "file": snap_name,
            "bytes": len(snapshot_bytes),
            "sha256": snap_sha,
        },
        "areas": areas_json,
    }
    (route_dir / "index.json").write_text(json.dumps(index_doc), encoding="utf-8")
    return index_doc


def _make_mock_conn(
    *,
    migration_exists: bool = True,
    fetchall_rows: list[tuple[Any, ...]] | None = None,
    rowcount: int = 0,
) -> tuple[MagicMock, MagicMock]:
    """Build a fake psycopg connection and cursor matching the boundary contract."""
    mock_cur = MagicMock()
    mock_cur.fetchone.return_value = (migration_exists,)
    mock_cur.fetchall.return_value = fetchall_rows if fetchall_rows is not None else []
    mock_cur.rowcount = rowcount

    mock_conn = MagicMock()
    mock_conn.__enter__.return_value = mock_conn
    mock_conn.cursor.return_value.__enter__.return_value = mock_cur
    mock_conn.transaction.return_value.__enter__.return_value = None
    return (mock_conn, mock_cur)


# ---------------------------------------------------------------------------
# Coordinate round-trip tests
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("map_id", [0, 1, 2991])
def test_lng_lat_to_client_xy_round_trip_within_0_001_yd(map_id: int) -> None:
    """`lng_lat_to_client_xy` inverts `coords.wow_to_lng_lat` within 0.001 yd on 200 seeded points per map."""
    placement = placement_of(map_id)
    fp = placement.footprint
    rng = random.Random(202600 + map_id)
    for _ in range(200):
        adt_x = rng.uniform(fp.min_x, fp.max_x + 1.0)
        adt_y = rng.uniform(fp.min_y, fp.max_y + 1.0)
        wow_y = (32.0 - adt_x) * ADT_SIZE_YARDS
        wow_x = (32.0 - adt_y) * ADT_SIZE_YARDS

        lng_lat = wow_to_lng_lat(map_id, wow_x, wow_y)
        assert lng_lat is not None
        got_x, got_y = lng_lat_to_client_xy(map_id, lng_lat[0], lng_lat[1])
        assert abs(got_x - wow_x) < 0.001
        assert abs(got_y - wow_y) < 0.001


def test_lng_lat_to_client_xy_unplaced_map_raises_layout_error() -> None:
    """A map without a placement in `LAYOUT` raises `LayoutError`."""
    with pytest.raises(LayoutError):
        lng_lat_to_client_xy(999999, 0.0, 0.0)


# ---------------------------------------------------------------------------
# load_index tests
# ---------------------------------------------------------------------------


def test_load_index_valid_with_areas(tmp_path: Path) -> None:
    """`load_index` parses a valid index with sorted areas and recomputes its generation."""
    route_dir = tmp_path / "route" / "v1"
    snap_bytes = _GOLDEN_SNAPSHOT_PATH.read_bytes()
    area_a = b"synthetic-grid-a"
    area_b = b"synthetic-grid-b"
    doc = _write_valid_route_dir(route_dir, snap_bytes, [(9001, area_a, 16), (9002, area_b, 32)])

    index = load_index(route_dir)
    assert index.generation == doc["generation"]
    assert index.build == "0.0.0.00000"
    assert index.curated_version == 1
    assert index.curated_revision == 1
    assert index.snapshot.file == doc["snapshot"]["file"]
    assert [area.map_id for area in index.areas] == [9001, 9002]


def test_load_index_empty_areas_boundary(tmp_path: Path) -> None:
    """An index with an empty `areas` array is accepted."""
    route_dir = tmp_path / "route" / "v1"
    doc = _write_valid_route_dir(route_dir, b"{}", [])

    index = load_index(route_dir)
    assert index.areas == []
    assert index.generation == doc["generation"]


def test_load_index_missing_file_raises_missing_error(tmp_path: Path) -> None:
    """Missing `index.json` raises `RouteDataMissingError`."""
    with pytest.raises(RouteDataMissingError):
        load_index(tmp_path / "route" / "v1")


def test_load_index_collects_all_problems_in_one_error(tmp_path: Path) -> None:
    """`load_index` aggregates wrong version, format, mismatched name, path escape, unsorted areas, and wrong generation."""
    route_dir = tmp_path / "route" / "v1"
    route_dir.mkdir(parents=True)
    snap_sha = _sha256(b"snapshot-payload")
    area1_sha = _sha256(b"area-1")
    area2_sha = _sha256(b"area-2")
    wrong_gen = _sha256(b"wrong-generation")[:16]

    bad_index = {
        "version": 99,
        "format": "wrong-format",
        "generation": wrong_gen,
        "build": "0.0.0.00000",
        "curatedVersion": 1,
        "curatedRevision": 1,
        "snapshot": {
            "file": "../outside.json",
            "bytes": 16,
            "sha256": snap_sha,
        },
        "areas": [
            {
                "mapId": 9002,
                "file": "/etc/passwd",
                "bytes": 6,
                "sha256": area2_sha,
                "cells": 4,
            },
            {
                "mapId": 9001,
                "file": f"areas/9001-{_sha256(b'other')[:16]}.warg",
                "bytes": 6,
                "sha256": area1_sha,
                "cells": 4,
            },
        ],
    }
    (route_dir / "index.json").write_text(json.dumps(bad_index), encoding="utf-8")

    with pytest.raises(RouteDataInvalidError) as exc_info:
        load_index(route_dir)

    problems = exc_info.value.problems
    joined = str(exc_info.value)
    assert any(p.startswith("/format:") for p in problems)
    assert any(p.startswith("/version:") for p in problems)
    assert any("/snapshot/file:" in p and "escapes" in p for p in problems)
    assert any("/snapshot/file:" in p and "name does not match sha256" in p for p in problems)
    assert any("/areas/0/file:" in p and "escapes" in p for p in problems)
    assert any("/areas/1/file:" in p and "name does not match sha256" in p for p in problems)
    assert any("/areas/1/mapId:" in p and "sorted" in p for p in problems)
    assert any(p.startswith("/generation:") for p in problems)
    for problem in problems:
        assert problem in joined


def test_load_index_duplicate_map_id_and_uppercase_hex_rejected(tmp_path: Path) -> None:
    """Duplicate `mapId` and uppercase hex `sha256` are rejected."""
    route_dir = tmp_path / "route" / "v1"
    route_dir.mkdir(parents=True)
    snap_sha_upper = _sha256(b"snap").upper()
    area_sha = _sha256(b"area")

    bad_index = {
        "version": 1,
        "format": "wowmap-route-data",
        "generation": _sha256(b"gen")[:16],
        "build": "0.0.0.00000",
        "curatedVersion": 1,
        "curatedRevision": 1,
        "snapshot": {
            "file": f"snapshot-{snap_sha_upper[:16]}.json",
            "bytes": 4,
            "sha256": snap_sha_upper,
        },
        "areas": [
            {
                "mapId": 9001,
                "file": f"areas/9001-{area_sha[:16]}.warg",
                "bytes": 4,
                "sha256": area_sha,
                "cells": 1,
            },
            {
                "mapId": 9001,
                "file": f"areas/9001-{area_sha[:16]}.warg",
                "bytes": 4,
                "sha256": area_sha,
                "cells": 1,
            },
        ],
    }
    (route_dir / "index.json").write_text(json.dumps(bad_index), encoding="utf-8")

    with pytest.raises(RouteDataInvalidError) as exc_info:
        load_index(route_dir)

    problems = exc_info.value.problems
    assert any("/snapshot/sha256:" in p for p in problems)
    assert any("/areas/1/mapId:" in p and "duplicate" in p for p in problems)


def test_load_index_fuzz_malformed_inputs(tmp_path: Path) -> None:
    """Fuzz `load_index` with random and mutated payloads: every invalid input raises `RouteDataInvalidError`."""
    route_dir = tmp_path / "route" / "v1"
    route_dir.mkdir(parents=True)
    rng = random.Random(4242)
    payloads: list[bytes] = [
        b"",
        b"not json",
        b"[]",
        b"null",
        b"42",
        b'{"version": true, "format": 123, "areas": "bad", "snapshot": []}',
        b'{"version": 1, "format": "wowmap-route-data", "areas": [null, 1, {}]}',
        b"\xff\xfe\xfd",
    ]
    for _ in range(30):
        random_obj = {
            rng.choice(["version", "format", "generation", "snapshot", "areas", "extra"]): rng.choice(
                [None, True, False, -1, 0, 1, "abc", [], {}, "../x"]
            )
            for _ in range(rng.randint(1, 5))
        }
        payloads.append(json.dumps(random_obj).encode("utf-8"))

    for raw in payloads:
        (route_dir / "index.json").write_bytes(raw)
        with pytest.raises(RouteDataInvalidError):
            load_index(route_dir)


# ---------------------------------------------------------------------------
# read_verified tests
# ---------------------------------------------------------------------------


def test_read_verified_accepts_matching_file_and_rejects_mismatches(tmp_path: Path) -> None:
    """`read_verified` returns bytes on match and refuses size mismatch and hash mismatch."""
    route_dir = tmp_path / "route" / "v1"
    content = b'{"ok":true}'
    sha = _sha256(content)
    ref = FileRef(file=f"snapshot-{sha[:16]}.json", bytes=len(content), sha256=sha)
    route_dir.mkdir(parents=True)
    (route_dir / ref.file).write_bytes(content)

    assert read_verified(route_dir, ref) == content

    wrong_size_ref = FileRef(file=ref.file, bytes=len(content) + 1, sha256=sha)
    with pytest.raises(RouteDataInvalidError) as size_exc:
        read_verified(route_dir, wrong_size_ref)
    assert any("size mismatch" in p for p in size_exc.value.problems)

    (route_dir / ref.file).write_bytes(b'{"ok":nope}')
    with pytest.raises(RouteDataInvalidError) as hash_exc:
        read_verified(route_dir, ref)
    assert any("sha256 mismatch" in p for p in hash_exc.value.problems)


def test_read_verified_never_opens_outside_route_dir(tmp_path: Path) -> None:
    """`read_verified` rejects traversal, absolute, and non-canonical names before opening any file."""
    route_dir = tmp_path / "route" / "v1"
    route_dir.mkdir(parents=True)
    secret_file = tmp_path / "secret.txt"
    secret_bytes = b"do-not-read"
    secret_file.write_bytes(secret_bytes)
    secret_sha = _sha256(secret_bytes)

    bad_refs: list[FileRef | AreaFileRef] = [
        FileRef(file="../../secret.txt", bytes=len(secret_bytes), sha256=secret_sha),
        FileRef(file=str(secret_file), bytes=len(secret_bytes), sha256=secret_sha),
        FileRef(file="areas\\..\\..\\secret.txt", bytes=len(secret_bytes), sha256=secret_sha),
        FileRef(file="snapshot-0000000000000000.json", bytes=len(secret_bytes), sha256=secret_sha),
        AreaFileRef(map_id=9001, file="../../secret.txt", bytes=len(secret_bytes), sha256=secret_sha, cells=1),
    ]
    for ref in bad_refs:
        with pytest.raises(RouteDataInvalidError):
            read_verified(route_dir, ref)


# ---------------------------------------------------------------------------
# Golden snapshot fixture -> migration 006 CHECK constraints
# ---------------------------------------------------------------------------


def test_golden_snapshot_maps_to_rows_meeting_migration_006_checks() -> None:
    """The golden snapshot fixture parses and maps to rows satisfying every CHECK constraint of migration 006."""
    snapshot = json.loads(_GOLDEN_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    snap_bytes = _GOLDEN_SNAPSHOT_PATH.read_bytes()
    snap_sha = _sha256(snap_bytes)
    index = RouteIndex(
        generation=_generation_for(snap_sha, [], snapshot["curatedVersion"], snapshot["curatedRevision"]),
        build=snapshot["build"],
        curated_version=snapshot["curatedVersion"],
        curated_revision=snapshot["curatedRevision"],
        snapshot=FileRef(file=f"snapshot-{snap_sha[:16]}.json", bytes=len(snap_bytes), sha256=snap_sha),
        areas=[],
    )

    validated = validate_snapshot(snapshot, index)
    rows = build_snapshot_rows(validated)

    assert _HEX16_RE.match(index.generation)
    assert _HEX64_RE.match(index.snapshot.sha256)

    assert len(rows["taxi_nodes"]) == 2
    for row in rows["taxi_nodes"]:
        assert 0 <= row[7] <= 3
        assert row[8] in ("client", "curated", "none")

    assert len(rows["taxi_paths"]) == 1
    for row in rows["taxi_paths"]:
        assert row[3] >= 0
        assert row[5] >= 0
        assert row[6] >= 0

    assert len(rows["taxi_path_points"]) == 2
    assert [row[1] for row in rows["taxi_path_points"]] == [0, 1]
    for row in rows["taxi_path_points"]:
        assert row[7] >= 0

    assert len(rows["areas"]) == 6
    for row in rows["areas"]:
        assert row[9] in (
            "curated",
            "content_tuning_area",
            "content_tuning_uimap",
            "exploration_level",
            "questie_npcs",
            "none",
        )
        assert row[12] is None or row[12] in ("alliance", "horde")
        assert row[13] in ("faction_mask", "curated", "none")

    assert len(rows["transport_routes"]) == 2
    for row in rows["transport_routes"]:
        assert row[1] in ("boat", "zeppelin", "tram", "portal", "crossing")
        assert row[4] in ("alliance", "horde", "neutral")
        assert row[5] >= 0
        assert row[7] is None or (1 <= row[7] <= 255)

    assert len(rows["transport_stops"]) == 4
    for row in rows["transport_stops"]:
        assert 0 < row[7] <= 40

    assert len(rows["transport_hops"]) == 4
    for row in rows["transport_hops"]:
        assert row[3] >= 0
        assert row[5] >= 0

    assert len(rows["elevators"]) == 1
    for row in rows["elevators"]:
        assert row[0] > 0
        assert _HEX16_RE.match(row[2])
        assert row[12] > 0
        assert row[14] >= 0
        assert row[16] >= 0

    assert len(rows["route_constants"]) == 6
    expected_const_names = {
        "flight_speed_yd_s",
        "hearthstone_cast_s",
        "board_s",
        "alight_s",
        "flight_connect_s",
        "remount_s",
    }
    assert {row[0] for row in rows["route_constants"]} == expected_const_names


def test_build_snapshot_rows_maps_null_level_source_to_none() -> None:
    """An area with `levelSource: null` is stored as `'none'` to satisfy migration 006 NOT NULL CHECK."""
    snapshot = json.loads(_GOLDEN_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    snapshot["areas"][0]["levelSource"] = None
    rows = build_snapshot_rows(snapshot)
    assert rows["areas"][0][9] == "none"


def test_validate_snapshot_rejects_mismatched_metadata() -> None:
    """`validate_snapshot` rejects wrong format, version, build, curatedVersion, and curatedRevision together."""
    snapshot = json.loads(_GOLDEN_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    snapshot["format"] = "bad-format"
    snapshot["version"] = 2
    snapshot["build"] = "9.9.9.99999"
    snapshot["curatedVersion"] = 99
    snapshot["curatedRevision"] = 99
    snap_sha = _sha256(b"x")
    index = RouteIndex(
        generation=_sha256(b"g")[:16],
        build="0.0.0.00000",
        curated_version=1,
        curated_revision=1,
        snapshot=FileRef(file=f"snapshot-{snap_sha[:16]}.json", bytes=1, sha256=snap_sha),
        areas=[],
    )

    with pytest.raises(RouteDataInvalidError) as exc_info:
        validate_snapshot(snapshot, index)
    problems = exc_info.value.problems
    assert any(p.startswith("/format:") for p in problems)
    assert any(p.startswith("/version:") for p in problems)
    assert any(p.startswith("/build:") for p in problems)
    assert any(p.startswith("/curatedVersion:") for p in problems)
    assert any(p.startswith("/curatedRevision:") for p in problems)


# ---------------------------------------------------------------------------
# replace_route_data tests
# ---------------------------------------------------------------------------


def test_replace_route_data_statement_order_single_transaction_and_bound_params() -> None:
    """`replace_route_data` deletes children before parents before any insert in one transaction and upserts `route_imports`."""
    snapshot = json.loads(_GOLDEN_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    snap_bytes = _GOLDEN_SNAPSHOT_PATH.read_bytes()
    snap_sha = _sha256(snap_bytes)
    index = RouteIndex(
        generation=_generation_for(snap_sha, [], snapshot["curatedVersion"], snapshot["curatedRevision"]),
        build=snapshot["build"],
        curated_version=snapshot["curatedVersion"],
        curated_revision=snapshot["curatedRevision"],
        snapshot=FileRef(file=f"snapshot-{snap_sha[:16]}.json", bytes=len(snap_bytes), sha256=snap_sha),
        areas=[],
    )
    innkeepers = [InnkeeperRow(npc_id=501, name="Synthetic Keeper", faction="alliance", map_id=0, x_yd=10.0, y_yd=20.0, spawn_count=1)]
    mock_conn, mock_cur = _make_mock_conn(migration_exists=True)

    ordered_sql: list[tuple[str, str, Any]] = []
    mock_cur.execute.side_effect = lambda sql, params=None: ordered_sql.append(("execute", sql, params))
    mock_cur.executemany.side_effect = lambda sql, params: ordered_sql.append(("executemany", sql, params))

    counts = replace_route_data(mock_conn, index, snapshot, innkeepers)

    mock_conn.transaction.assert_called_once()
    assert counts["route_imports"] == 1
    assert counts["taxi_nodes"] == 2
    assert counts["route_innkeepers"] == 1

    # Strip the initial migration check SELECT.
    assert "to_regclass('public.route_imports')" in ordered_sql[0][1]
    write_ops = ordered_sql[1:]

    delete_indices = [i for i, (_, sql, _) in enumerate(write_ops) if sql.strip().startswith("DELETE FROM")]
    insert_indices = [i for i, (_, sql, _) in enumerate(write_ops) if sql.strip().startswith("INSERT INTO")]
    assert delete_indices
    assert insert_indices
    assert max(delete_indices) < min(insert_indices)

    delete_tables = [write_ops[i][1].strip().removeprefix("DELETE FROM ") for i in delete_indices]
    assert "route_imports" not in delete_tables
    assert delete_tables.index("taxi_path_points") < delete_tables.index("taxi_paths") < delete_tables.index("taxi_nodes")
    assert delete_tables.index("transport_hops") < delete_tables.index("transport_routes")
    assert delete_tables.index("transport_stops") < delete_tables.index("transport_routes")

    insert_tables = [
        write_ops[i][1].strip().split()[2]
        for i in insert_indices
    ]
    assert insert_tables.index("taxi_nodes") < insert_tables.index("taxi_paths") < insert_tables.index("taxi_path_points")
    assert insert_tables.index("transport_routes") < insert_tables.index("transport_stops")
    assert insert_tables.index("transport_routes") < insert_tables.index("transport_hops")
    assert insert_tables[-1] == "route_imports"

    last_method, last_sql, last_params = write_ops[-1]
    assert last_method == "execute"
    assert "ON CONFLICT (generation) DO UPDATE" in last_sql
    assert last_params[0] == index.generation
    assert last_params[4] == index.snapshot.sha256

    # Every insert/upsert passes bound parameters and never embeds data values in SQL text.
    for _, sql, params in write_ops:
        if sql.strip().startswith("INSERT INTO"):
            assert "%s" in sql
            assert params is not None
            assert index.generation not in sql
            assert "Synthetic Keeper" not in sql


def test_replace_route_data_raises_migration_missing_when_regclass_is_null() -> None:
    """`replace_route_data` raises `MigrationMissingError` when `to_regclass('public.route_imports')` is false/null."""
    snapshot = json.loads(_GOLDEN_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    snap_sha = _sha256(b"x")
    index = RouteIndex(
        generation=_sha256(b"g")[:16],
        build=snapshot["build"],
        curated_version=1,
        curated_revision=1,
        snapshot=FileRef(file=f"snapshot-{snap_sha[:16]}.json", bytes=1, sha256=snap_sha),
        areas=[],
    )
    mock_conn, _ = _make_mock_conn(migration_exists=False)

    with pytest.raises(MigrationMissingError):
        replace_route_data(mock_conn, index, snapshot, [])


# ---------------------------------------------------------------------------
# select_innkeepers tests
# ---------------------------------------------------------------------------


def test_select_innkeepers_filters_by_flag_picks_smallest_spawn_and_counts_unplaced() -> None:
    """`select_innkeepers` queries by `NpcFlag.INNKEEPER`, keeps smallest `(map_id, x, y)`, and counts unplaced NPCs."""
    # Verify a dual REPAIR|INNKEEPER NPC is classified as service_kind='repair' by M1,
    # proving why the SQL filter uses the INNKEEPER bitmask rather than service_kind='innkeeper'.
    dual_flags = int(NpcFlag.REPAIR | NpcFlag.INNKEEPER)
    assert classify_npc(3001, dual_flags, 0, None) == ("service", "repair", "repair")

    p1 = wow_to_lng_lat(0, 500.0, 100.0)
    p2 = wow_to_lng_lat(0, 200.0, 400.0)
    p3 = wow_to_lng_lat(1, -100.0, 50.0)
    assert p1 is not None and p2 is not None and p3 is not None

    fake_rows = [
        # Dual repair+innkeeper with 2 placed spawns on map 0 + 1 unplaced spawn on map 9999:
        # smallest (map_id, x, y) is (0, 200.0, 400.0), placed spawn_count = 2.
        (3001, "Repairing Keeper", "alliance", 0, p1[0], p1[1]),
        (3001, "Repairing Keeper", "alliance", 0, p2[0], p2[1]),
        (3001, "Repairing Keeper", "alliance", 9999, 0.0, 0.0),
        # Innkeeper with 1 placed spawn on map 1.
        (3002, "Desert Keeper", "horde", 1, p3[0], p3[1]),
        # Innkeeper with only unplaced spawns -> skipped and counted in innkeepers_unplaced.
        (3003, "Dungeon Keeper", "neutral", 8888, 0.0, 0.0),
    ]
    mock_conn, mock_cur = _make_mock_conn(fetchall_rows=fake_rows)
    stats: dict[str, int] = {}

    rows = select_innkeepers(mock_conn, stats=stats)

    executed_sql, executed_params = mock_cur.execute.call_args.args
    assert "npc_flags & %s" in executed_sql
    assert "service_kind" not in executed_sql
    assert executed_params == (int(NpcFlag.INNKEEPER),)

    assert len(rows) == 2
    assert rows[0].npc_id == 3001
    assert rows[0].map_id == 0
    assert abs(rows[0].x_yd - 200.0) < 0.001
    assert abs(rows[0].y_yd - 400.0) < 0.001
    assert rows[0].spawn_count == 2

    assert rows[1].npc_id == 3002
    assert rows[1].map_id == 1
    assert abs(rows[1].x_yd - (-100.0)) < 0.001
    assert abs(rows[1].y_yd - 50.0) < 0.001
    assert rows[1].spawn_count == 1

    assert stats["innkeepers_unplaced"] == 1


def test_select_innkeepers_empty_result() -> None:
    """Empty innkeeper query returns `[]` and `innkeepers_unplaced == 0`."""
    mock_conn, _ = _make_mock_conn(fetchall_rows=[])
    stats: dict[str, int] = {}

    rows = select_innkeepers(mock_conn, stats=stats)

    assert rows == []
    assert stats["innkeepers_unplaced"] == 0


# ---------------------------------------------------------------------------
# run() and CLI tests
# ---------------------------------------------------------------------------


def test_run_end_to_end_verifies_files_and_commits(tmp_path: Path) -> None:
    """`run` verifies index, snapshot, and area files, selects innkeepers, replaces tables, and returns counts."""
    route_dir = tmp_path / "route" / "v1"
    snap_bytes = _GOLDEN_SNAPSHOT_PATH.read_bytes()
    doc = _write_valid_route_dir(route_dir, snap_bytes, [(9001, b"synthetic-grid", 16)])

    mock_conn, _ = _make_mock_conn(migration_exists=True, fetchall_rows=[])
    with patch("wowmap_import.route_data_db.psycopg.connect", return_value=mock_conn) as mock_connect:
        result = run(tmp_path, "postgresql://test")

    mock_connect.assert_called_once_with("postgresql://test", connect_timeout=10)
    assert isinstance(result, RouteDataDbResult)
    assert result.generation == doc["generation"]
    assert result.rows["taxi_nodes"] == 2
    assert result.rows["route_imports"] == 1
    assert result.innkeepers == 0
    assert result.innkeepers_unplaced == 0
    assert result.display_baselines == 0


def test_run_syncs_display_baselines_inside_transaction_after_load_and_logs_count(tmp_path: Path) -> None:
    """`run` calls `sync_display_baselines` on the same connection inside the outer transaction after `route_imports`."""
    route_dir = tmp_path / "route" / "v1"
    snap_bytes = _GOLDEN_SNAPSHOT_PATH.read_bytes()
    _write_valid_route_dir(route_dir, snap_bytes, [(9001, b"synthetic-grid", 16)])

    events: list[str] = []
    mock_conn, mock_cur = _make_mock_conn(migration_exists=True, fetchall_rows=[], rowcount=1)
    mock_conn.transaction.return_value.__enter__.side_effect = lambda: events.append("tx.enter")
    mock_conn.transaction.return_value.__exit__.side_effect = lambda *_args: events.append("tx.exit")

    def _record_execute(sql: str, params: Any = None) -> None:
        normalized = " ".join(sql.split())
        if "INSERT INTO route_imports" in normalized:
            events.append("route_imports.upsert")
        elif normalized.startswith("UPDATE maps SET display_baseline_z"):
            events.append("maps.sync_display_baseline")

    mock_cur.execute.side_effect = _record_execute

    with (
        patch("wowmap_import.route_data_db.psycopg.connect", return_value=mock_conn),
        patch("wowmap_import.route_data_db.telemetry.log") as mock_log,
    ):
        result = run(tmp_path, "postgresql://test")

    assert result.display_baselines == 3
    # Outer transaction wraps both `replace_route_data` (inner savepoint) and `sync_display_baselines`.
    assert events[0] == "tx.enter"
    assert events[-1] == "tx.exit"
    upsert_idx = events.index("route_imports.upsert")
    first_sync_idx = events.index("maps.sync_display_baseline")
    assert upsert_idx < first_sync_idx
    assert events.count("maps.sync_display_baseline") == 3

    info_calls = [call for call in mock_log.call_args_list if call.args[1] == "route_data.db_load"]
    assert len(info_calls) == 1
    assert info_calls[0].kwargs["display_baselines"] == 3


def test_run_raises_migration_missing_when_display_baseline_column_absent_and_writes_nothing(tmp_path: Path) -> None:
    """`run` checks migration 008 before writing and raises `MigrationMissingError` when the column is absent."""
    route_dir = tmp_path / "route" / "v1"
    snap_bytes = _GOLDEN_SNAPSHOT_PATH.read_bytes()
    _write_valid_route_dir(route_dir, snap_bytes, [(9001, b"synthetic-grid", 16)])

    mock_conn, mock_cur = _make_mock_conn(migration_exists=True, fetchall_rows=[])
    # First check is `public.route_imports` (present), second check is `maps.display_baseline_z` (absent).
    mock_cur.fetchone.side_effect = [(True,), (False,)]

    with patch("wowmap_import.route_data_db.psycopg.connect", return_value=mock_conn):
        with pytest.raises(MigrationMissingError, match="column maps.display_baseline_z does not exist"):
            run(tmp_path, "postgresql://test")

    mock_conn.transaction.assert_not_called()
    assert not any(
        "DELETE FROM" in call.args[0] or "INSERT INTO" in call.args[0] or "UPDATE maps" in call.args[0]
        for call in mock_cur.execute.call_args_list
    )


def test_cli_route_data_db_missing_index_returns_1_and_writes_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`cli.main(['route-data-db'])` without `index.json` returns 1 and never connects to Postgres."""
    monkeypatch.setenv("WOW_ROOT", str(tmp_path / "wow"))
    monkeypatch.setenv("TILES_DIR", str(tmp_path / "tiles"))
    monkeypatch.setenv("CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("DATABASE_URL", "postgresql://test")

    with patch("wowmap_import.route_data_db.psycopg.connect") as mock_connect:
        exit_code = cli.main(["route-data-db"])

    assert exit_code == 1
    mock_connect.assert_not_called()


def test_cli_route_data_db_unknown_flag_exits_2() -> None:
    """An unknown flag on `route-data-db` exits with status 2."""
    with pytest.raises(SystemExit) as exc_info:
        cli.main(["route-data-db", "--unknown-flag"])
    assert exc_info.value.code == 2
