"""Load a verified route-data generation from `TILES_DIR/route/v1/` into Postgres."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import hashlib
import json
import logging
from pathlib import Path, PurePosixPath
import re
import time
from typing import Any

import psycopg
from wowread.wmo import ADT_SIZE_YARDS

from . import telemetry
from .coords import ADT_ORIGIN_INDEX, lng_lat_to_world_yards
from .maps_db import MigrationMissingError, require_display_baseline_column, sync_display_baselines
from .npcs import NpcFlag
from .world import LayoutError, placement_of

ROUTE_SUBDIR = Path("route") / "v1"
INDEX_FILENAME = "index.json"
INDEX_FORMAT = "wowmap-route-data"
INDEX_VERSION = 1
SNAPSHOT_FORMAT = "wowmap-route-snapshot"
SNAPSHOT_VERSION = 1

_HEX16_RE = re.compile(r"^[0-9a-f]{16}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_AREA_FILE_RE = re.compile(r"^areas/([0-9]+)-([0-9a-f]{16})\.warg$")
_UINT32_MAX = (1 << 32) - 1

_INDEX_KEYS = frozenset(
    {
        "version",
        "format",
        "generation",
        "build",
        "curatedVersion",
        "curatedRevision",
        "snapshot",
        "areas",
    }
)
_SNAPSHOT_REF_KEYS = frozenset({"file", "bytes", "sha256"})
_AREA_REF_KEYS = frozenset({"mapId", "file", "bytes", "sha256", "cells"})

_CONSTANT_KEY_MAP: tuple[tuple[str, str], ...] = (
    ("flightSpeedYdS", "flight_speed_yd_s"),
    ("hearthstoneCastS", "hearthstone_cast_s"),
    ("boardS", "board_s"),
    ("alightS", "alight_s"),
    ("flightConnectS", "flight_connect_s"),
    ("remountS", "remount_s"),
)

_DELETE_STATEMENTS: tuple[tuple[str, str], ...] = (
    ("taxi_path_points", "DELETE FROM taxi_path_points"),
    ("taxi_paths", "DELETE FROM taxi_paths"),
    ("taxi_nodes", "DELETE FROM taxi_nodes"),
    ("transport_hops", "DELETE FROM transport_hops"),
    ("transport_stops", "DELETE FROM transport_stops"),
    ("transport_routes", "DELETE FROM transport_routes"),
    ("areas", "DELETE FROM areas"),
    ("elevators", "DELETE FROM elevators"),
    ("route_constants", "DELETE FROM route_constants"),
    ("route_innkeepers", "DELETE FROM route_innkeepers"),
)

_INSERT_TAXI_NODES_SQL = """
INSERT INTO taxi_nodes (
    id, map_id, name, x_yd, y_yd, z_yd, raw_flags, faction_mask, faction_source, on_grid
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_TAXI_PATHS_SQL = """
INSERT INTO taxi_paths (
    id, from_node_id, to_node_id, cost_copper, fare_is_estimated, length_yd, stop_delay_s, delay_is_estimated
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_TAXI_PATH_POINTS_SQL = """
INSERT INTO taxi_path_points (
    path_id, node_index, map_id, x_yd, y_yd, z_yd, flags, delay_s
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_AREAS_SQL = """
INSERT INTO areas (
    id, map_id, parent_id, name, faction_group_mask, flags0, flags1,
    min_level, max_level, level_source, level_is_estimated, level_from_area_id,
    hub_faction, hub_source, hub_from_area_id, is_sanctuary
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_TRANSPORT_ROUTES_SQL = """
INSERT INTO transport_routes (
    key, kind, name_en, name_es, faction, fare_copper, fare_is_estimated, min_level, taxi_path_id
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_TRANSPORT_STOPS_SQL = """
INSERT INTO transport_stops (
    route_key, stop_key, stop_index, map_id, x_yd, y_yd, z_yd, board_radius_yd, name_en, name_es, on_grid
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_TRANSPORT_HOPS_SQL = """
INSERT INTO transport_hops (
    route_key, from_stop, to_stop, ride_s, ride_is_estimated, wait_s, wait_is_estimated
) VALUES (%s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_ELEVATORS_SQL = """
INSERT INTO elevators (
    link_id, key, geometry_hash, name_en, name_es, map_id,
    bottom_x_yd, bottom_y_yd, bottom_z_yd, top_x_yd, top_y_yd, top_z_yd,
    radius_yd, bidirectional, ride_s, ride_is_estimated, wait_s, wait_is_estimated
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
"""

_INSERT_ROUTE_CONSTANTS_SQL = """
INSERT INTO route_constants (name, value, is_estimated)
VALUES (%s, %s, %s)
"""

_INSERT_ROUTE_INNKEEPERS_SQL = """
INSERT INTO route_innkeepers (npc_id, name, faction, map_id, x_yd, y_yd, spawn_count)
VALUES (%s, %s, %s, %s, %s, %s, %s)
"""

_UPSERT_ROUTE_IMPORTS_SQL = """
INSERT INTO route_imports (
    generation, build, curated_version, curated_revision, snapshot_sha256, summary, imported_at
) VALUES (%s, %s, %s, %s, %s, %s::jsonb, now())
ON CONFLICT (generation) DO UPDATE SET
    build = EXCLUDED.build,
    curated_version = EXCLUDED.curated_version,
    curated_revision = EXCLUDED.curated_revision,
    snapshot_sha256 = EXCLUDED.snapshot_sha256,
    summary = EXCLUDED.summary,
    imported_at = now()
"""

_SELECT_INNKEEPERS_SQL = """
SELECT n.id, n.name, n.faction, mp.map_id, ST_X(mp.geom), ST_Y(mp.geom)
FROM npcs n
JOIN map_points mp ON mp.npc_id = n.id
WHERE n.category = 'service'
  AND (n.npc_flags & %s) <> 0
  AND mp.layer = 'services'
"""

_CHECK_MIGRATION_SQL = "SELECT to_regclass('public.route_imports') IS NOT NULL"


class RouteDataMissingError(Exception):
    """Raised when `route/v1/index.json` does not exist."""


class RouteDataInvalidError(Exception):
    """Raised when route-data index, files, or snapshot fail validation.

    Attributes:
        problems: Every validation failure collected for the rejected input.
    """

    def __init__(self, problems: list[str]) -> None:
        """Create an error carrying every validation problem.

        Args:
            problems: Non-empty list of human-readable problem strings.
        """
        self.problems = list(problems)
        message = "; ".join(self.problems)
        super().__init__(message)


@dataclass(frozen=True, slots=True)
class FileRef:
    """Reference to a hashed file inside `route/v1/`.

    Attributes:
        file: Relative POSIX path inside `route/v1/`.
        bytes: Expected file size in bytes.
        sha256: Expected 64-character lowercase hexadecimal SHA-256 digest.
    """

    file: str
    bytes: int
    sha256: str


@dataclass(frozen=True, slots=True)
class AreaFileRef:
    """Reference to one area-grid `.warg` file inside `route/v1/`.

    Attributes:
        map_id: Numeric WoW map identifier.
        file: Relative POSIX path inside `route/v1/`.
        bytes: Expected file size in bytes.
        sha256: Expected 64-character lowercase hexadecimal SHA-256 digest.
        cells: Expected number of grid cells in the file.
    """

    map_id: int
    file: str
    bytes: int
    sha256: str
    cells: int


@dataclass(frozen=True, slots=True)
class RouteIndex:
    """Validated contents of `route/v1/index.json`.

    Attributes:
        generation: 16-character lowercase hexadecimal generation identifier.
        build: Client build string.
        curated_version: Curated transport/levels file version.
        curated_revision: Curated transport/levels file revision.
        snapshot: Verified reference to the snapshot JSON file.
        areas: Verified references to the area grid files, sorted by `map_id`.
    """

    generation: str
    build: str
    curated_version: int
    curated_revision: int
    snapshot: FileRef
    areas: list[AreaFileRef]


@dataclass(frozen=True, slots=True)
class InnkeeperRow:
    """One innkeeper bind point ready to insert into `route_innkeepers`.

    Attributes:
        npc_id: Creature entry identifier.
        name: Display name of the innkeeper.
        faction: Normalized faction (`alliance`, `horde`, or `neutral`).
        map_id: Numeric WoW map identifier of the chosen spawn.
        x_yd: Client world North/South coordinate in yards.
        y_yd: Client world West/East coordinate in yards.
        spawn_count: Count of placed spawns for this NPC (`>= 1`).
    """

    npc_id: int
    name: str
    faction: str
    map_id: int
    x_yd: float
    y_yd: float
    spawn_count: int


@dataclass(frozen=True, slots=True)
class RouteDataDbResult:
    """Summary returned by `run` after committing a route-data load.

    Attributes:
        generation: Loaded generation identifier.
        rows: Row counts inserted per table name.
        innkeepers: Number of innkeepers inserted into `route_innkeepers`.
        innkeepers_unplaced: Number of innkeepers skipped because none of their spawns lie on a placed map.
        display_baselines: Number of existing `maps` rows whose `display_baseline_z` was updated.
    """

    generation: str
    rows: dict[str, int]
    innkeepers: int
    innkeepers_unplaced: int
    display_baselines: int


def _is_non_negative_int(value: Any, *, max_value: int | None = None) -> bool:
    """Return whether `value` is a non-boolean integer within `[0, max_value]`."""
    if isinstance(value, bool) or not isinstance(value, int):
        return False
    if value < 0:
        return False
    if max_value is not None and value > max_value:
        return False
    return True


def _is_path_escaping(file_name: str) -> bool:
    """Return whether a relative file name attempts path traversal or uses absolute/backslash paths."""
    if not file_name or "\\" in file_name or "\x00" in file_name:
        return True
    posix = PurePosixPath(file_name)
    if posix.is_absolute() or Path(file_name).is_absolute():
        return True
    if any(part in ("..", "") for part in posix.parts):
        return True
    return False


def _compute_generation(
    snapshot_sha256: str,
    areas: list[tuple[int, str]],
    curated_version: int,
    curated_revision: int,
) -> str:
    """Compute the 16-hex generation id from canonical ASCII lines."""
    lines = [
        "wowmap-route-generation 1\n",
        f"snapshot {snapshot_sha256}\n",
    ]
    for map_id, area_sha256 in sorted(areas, key=lambda item: item[0]):
        lines.append(f"area {map_id} {area_sha256}\n")
    lines.append(f"curated {curated_version} {curated_revision}\n")
    payload = "".join(lines).encode("ascii")
    digest = hashlib.sha256(payload).hexdigest()[:16]
    return digest


def _check_unknown_keys(
    mapping: Mapping[str, Any],
    allowed: frozenset[str],
    pointer: str,
    problems: list[str],
) -> None:
    """Append one problem per key in `mapping` that is not in `allowed`."""
    for key in sorted(mapping.keys()):
        if key not in allowed:
            problems.append(f"{pointer}/{key}: unknown field")


def _parse_snapshot_ref(raw: Any, problems: list[str]) -> FileRef | None:
    """Validate the `/snapshot` object of `index.json` and append every problem."""
    if not isinstance(raw, dict):
        problems.append("/snapshot: expected object")
        return None
    _check_unknown_keys(raw, _SNAPSHOT_REF_KEYS, "/snapshot", problems)

    file_val = raw.get("file")
    if "file" not in raw:
        problems.append("/snapshot/file: missing field")
        file_name: str | None = None
    elif not isinstance(file_val, str):
        problems.append("/snapshot/file: expected string")
        file_name = None
    else:
        file_name = file_val
        if _is_path_escaping(file_name):
            problems.append("/snapshot/file: path escapes route/v1/")

    bytes_val = raw.get("bytes")
    if "bytes" not in raw:
        problems.append("/snapshot/bytes: missing field")
        byte_count: int | None = None
    elif not _is_non_negative_int(bytes_val):
        problems.append("/snapshot/bytes: expected non-negative integer")
        byte_count = None
    else:
        byte_count = bytes_val

    sha_val = raw.get("sha256")
    if "sha256" not in raw:
        problems.append("/snapshot/sha256: missing field")
        sha256: str | None = None
    elif not isinstance(sha_val, str) or not _HEX64_RE.match(sha_val):
        problems.append("/snapshot/sha256: expected 64 lowercase hex characters")
        sha256 = None
    else:
        sha256 = sha_val

    if file_name is not None and sha256 is not None:
        expected_name = f"snapshot-{sha256[:16]}.json"
        if file_name != expected_name:
            problems.append(f"/snapshot/file: name does not match sha256 (expected {expected_name})")

    if file_name is None or byte_count is None or sha256 is None:
        return None
    return FileRef(file=file_name, bytes=byte_count, sha256=sha256)


def _parse_area_ref(raw: Any, index: int, problems: list[str]) -> tuple[AreaFileRef | None, int | None, str | None]:
    """Validate one `/areas/<i>` entry and return `(ref, map_id, sha256)`."""
    pointer = f"/areas/{index}"
    if not isinstance(raw, dict):
        problems.append(f"{pointer}: expected object")
        return (None, None, None)
    _check_unknown_keys(raw, _AREA_REF_KEYS, pointer, problems)

    map_val = raw.get("mapId")
    if "mapId" not in raw:
        problems.append(f"{pointer}/mapId: missing field")
        map_id: int | None = None
    elif not _is_non_negative_int(map_val, max_value=_UINT32_MAX):
        problems.append(f"{pointer}/mapId: expected unsigned 32-bit integer")
        map_id = None
    else:
        map_id = map_val

    file_val = raw.get("file")
    if "file" not in raw:
        problems.append(f"{pointer}/file: missing field")
        file_name: str | None = None
    elif not isinstance(file_val, str):
        problems.append(f"{pointer}/file: expected string")
        file_name = None
    else:
        file_name = file_val
        if _is_path_escaping(file_name):
            problems.append(f"{pointer}/file: path escapes route/v1/")

    bytes_val = raw.get("bytes")
    if "bytes" not in raw:
        problems.append(f"{pointer}/bytes: missing field")
        byte_count: int | None = None
    elif not _is_non_negative_int(bytes_val):
        problems.append(f"{pointer}/bytes: expected non-negative integer")
        byte_count = None
    else:
        byte_count = bytes_val

    sha_val = raw.get("sha256")
    if "sha256" not in raw:
        problems.append(f"{pointer}/sha256: missing field")
        sha256: str | None = None
    elif not isinstance(sha_val, str) or not _HEX64_RE.match(sha_val):
        problems.append(f"{pointer}/sha256: expected 64 lowercase hex characters")
        sha256 = None
    else:
        sha256 = sha_val

    cells_val = raw.get("cells")
    if "cells" not in raw:
        problems.append(f"{pointer}/cells: missing field")
        cells: int | None = None
    elif not _is_non_negative_int(cells_val, max_value=_UINT32_MAX):
        problems.append(f"{pointer}/cells: expected unsigned 32-bit integer")
        cells = None
    else:
        cells = cells_val

    if file_name is not None and map_id is not None and sha256 is not None:
        expected_name = f"areas/{map_id}-{sha256[:16]}.warg"
        if file_name != expected_name:
            problems.append(f"{pointer}/file: name does not match sha256 (expected {expected_name})")

    if map_id is None or file_name is None or byte_count is None or sha256 is None or cells is None:
        return (None, map_id, sha256)
    ref = AreaFileRef(map_id=map_id, file=file_name, bytes=byte_count, sha256=sha256, cells=cells)
    return (ref, map_id, sha256)


def load_index(route_dir: Path) -> RouteIndex:
    """Parse and validate `index.json` (version, format, names against hashes, generation recomputed).

    Args:
        route_dir: Directory containing `index.json` (typically `TILES_DIR/route/v1`).

    Returns:
        Validated :class:`RouteIndex`.

    Raises:
        RouteDataMissingError: If `index.json` does not exist in `route_dir`.
        RouteDataInvalidError: If the index is malformed or fails any validation rule (every problem collected).
    """
    index_path = route_dir / INDEX_FILENAME
    if not index_path.is_file():
        raise RouteDataMissingError(f"route index not found at {index_path}")

    try:
        raw_text = index_path.read_text(encoding="utf-8")
        document = json.loads(raw_text)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RouteDataInvalidError([f"/: invalid JSON ({exc})"]) from exc

    if not isinstance(document, dict):
        raise RouteDataInvalidError(["/: expected JSON object"])

    problems: list[str] = []
    _check_unknown_keys(document, _INDEX_KEYS, "", problems)

    if "format" not in document:
        problems.append("/format: missing field")
    elif not isinstance(document["format"], str):
        problems.append("/format: expected string")
    elif document["format"] != INDEX_FORMAT:
        problems.append(f"/format: expected {INDEX_FORMAT!r}, got {document['format']!r}")

    if "version" not in document:
        problems.append("/version: missing field")
    elif not _is_non_negative_int(document["version"]):
        problems.append("/version: expected non-negative integer")
    elif document["version"] != INDEX_VERSION:
        problems.append(f"/version: unsupported version {document['version']}")

    generation_val = document.get("generation")
    if "generation" not in document:
        problems.append("/generation: missing field")
        generation: str | None = None
    elif not isinstance(generation_val, str) or not _HEX16_RE.match(generation_val):
        problems.append("/generation: expected 16 lowercase hex characters")
        generation = None
    else:
        generation = generation_val

    build_val = document.get("build")
    if "build" not in document:
        problems.append("/build: missing field")
        build: str | None = None
    elif not isinstance(build_val, str):
        problems.append("/build: expected string")
        build = None
    else:
        build = build_val

    curated_ver_val = document.get("curatedVersion")
    if "curatedVersion" not in document:
        problems.append("/curatedVersion: missing field")
        curated_version: int | None = None
    elif not _is_non_negative_int(curated_ver_val, max_value=_UINT32_MAX):
        problems.append("/curatedVersion: expected unsigned 32-bit integer")
        curated_version = None
    else:
        curated_version = curated_ver_val

    curated_rev_val = document.get("curatedRevision")
    if "curatedRevision" not in document:
        problems.append("/curatedRevision: missing field")
        curated_revision: int | None = None
    elif not _is_non_negative_int(curated_rev_val, max_value=_UINT32_MAX):
        problems.append("/curatedRevision: expected unsigned 32-bit integer")
        curated_revision = None
    else:
        curated_revision = curated_rev_val

    if "snapshot" not in document:
        problems.append("/snapshot: missing field")
        snapshot_ref: FileRef | None = None
    else:
        snapshot_ref = _parse_snapshot_ref(document["snapshot"], problems)

    areas: list[AreaFileRef] = []
    area_hash_pairs: list[tuple[int, str]] = []
    areas_valid_for_gen = False
    if "areas" not in document:
        problems.append("/areas: missing field")
    elif not isinstance(document["areas"], list):
        problems.append("/areas: expected array")
    else:
        areas_valid_for_gen = True
        seen_map_ids: set[int] = set()
        previous_map_id: int | None = None
        for idx, entry in enumerate(document["areas"]):
            area_ref, map_id, area_sha = _parse_area_ref(entry, idx, problems)
            if map_id is not None:
                if map_id in seen_map_ids:
                    problems.append(f"/areas/{idx}/mapId: duplicate mapId {map_id}")
                    areas_valid_for_gen = False
                else:
                    if previous_map_id is not None and map_id < previous_map_id:
                        problems.append(f"/areas/{idx}/mapId: areas are not sorted by mapId")
                    seen_map_ids.add(map_id)
                    previous_map_id = map_id
            if map_id is not None and area_sha is not None:
                area_hash_pairs.append((map_id, area_sha))
            else:
                areas_valid_for_gen = False
            if area_ref is not None:
                areas.append(area_ref)

    snapshot_sha = (
        snapshot_ref.sha256
        if snapshot_ref is not None
        else (
            document["snapshot"]["sha256"]
            if isinstance(document.get("snapshot"), dict)
            and isinstance(document["snapshot"].get("sha256"), str)
            and _HEX64_RE.match(document["snapshot"]["sha256"])
            else None
        )
    )
    if (
        generation is not None
        and snapshot_sha is not None
        and curated_version is not None
        and curated_revision is not None
        and areas_valid_for_gen
    ):
        expected_gen = _compute_generation(snapshot_sha, area_hash_pairs, curated_version, curated_revision)
        if generation != expected_gen:
            problems.append(f"/generation: generation mismatch (expected {expected_gen}, got {generation})")

    if problems:
        raise RouteDataInvalidError(problems)

    assert generation is not None
    assert build is not None
    assert curated_version is not None
    assert curated_revision is not None
    assert snapshot_ref is not None
    return RouteIndex(
        generation=generation,
        build=build,
        curated_version=curated_version,
        curated_revision=curated_revision,
        snapshot=snapshot_ref,
        areas=areas,
    )


def _validate_ref_before_open(ref: FileRef | AreaFileRef) -> None:
    """Validate that a file reference has a canonical hash-derived name inside `route/v1/`."""
    problems: list[str] = []
    if not isinstance(ref.sha256, str) or not _HEX64_RE.match(ref.sha256):
        problems.append("/sha256: expected 64 lowercase hex characters")
    if not _is_non_negative_int(ref.bytes):
        problems.append("/bytes: expected non-negative integer")
    if not isinstance(ref.file, str) or _is_path_escaping(ref.file):
        problems.append("/file: path escapes route/v1/")
    elif not problems:
        prefix = ref.sha256[:16]
        if isinstance(ref, AreaFileRef):
            expected = f"areas/{ref.map_id}-{prefix}.warg"
            if ref.file != expected:
                problems.append(f"/file: name does not match sha256 (expected {expected})")
        else:
            expected_snapshot = f"snapshot-{prefix}.json"
            area_match = _AREA_FILE_RE.match(ref.file)
            is_valid_area = area_match is not None and area_match.group(2) == prefix
            if ref.file != expected_snapshot and not is_valid_area:
                problems.append(f"/file: name does not match sha256 (expected {expected_snapshot})")
    if problems:
        raise RouteDataInvalidError(problems)


def read_verified(route_dir: Path, ref: FileRef | AreaFileRef) -> bytes:
    """Read one named file inside `route_dir` and check its size and full SHA-256.

    Refuses any file name that does not match its hash-derived canonical form or escapes `route_dir` before opening it.

    Args:
        route_dir: Root directory of the route-data generation (`TILES_DIR/route/v1`).
        ref: File reference naming the relative file, expected byte length, and SHA-256 digest.

    Returns:
        Raw bytes of the verified file.

    Raises:
        RouteDataInvalidError: If the name is invalid, escapes `route_dir`, is missing, or fails size/hash checks.
    """
    _validate_ref_before_open(ref)
    resolved_root = route_dir.resolve()
    candidate = route_dir / PurePosixPath(ref.file)
    resolved_candidate = candidate.resolve()
    if not resolved_candidate.is_relative_to(resolved_root):
        raise RouteDataInvalidError([f"/{ref.file}: resolved path escapes route/v1/"])
    if not resolved_candidate.is_file():
        raise RouteDataInvalidError([f"/{ref.file}: referenced file is missing"])

    raw = resolved_candidate.read_bytes()
    problems: list[str] = []
    if len(raw) != ref.bytes:
        problems.append(f"/{ref.file}: size mismatch (expected {ref.bytes}, got {len(raw)})")
    actual_sha256 = hashlib.sha256(raw).hexdigest()
    if actual_sha256 != ref.sha256:
        problems.append(f"/{ref.file}: sha256 mismatch (expected {ref.sha256}, got {actual_sha256})")
    if problems:
        raise RouteDataInvalidError(problems)
    return raw


def lng_lat_to_client_xy(map_id: int, lng: float, lat: float) -> tuple[float, float]:
    """Convert a stored `map_points.geom` point on the stitched plane to client world `(x, y)` of `map_id`.

    The exact inverse of `coords.wow_to_lng_lat`: `lng_lat_to_world_yards`, then
    `adt_x = world_x / ADT_SIZE_YARDS - placement.world_x`,
    `adt_y = world_y / ADT_SIZE_YARDS - placement.world_y`, then
    `y = (32 - adt_x) * ADT_SIZE_YARDS`, `x = (32 - adt_y) * ADT_SIZE_YARDS`.

    Args:
        map_id: Numeric WoW continent map identifier.
        lng: Longitude in degrees (`EPSG:4326`).
        lat: Latitude in degrees (`EPSG:4326`).

    Returns:
        Tuple `(x_yd, y_yd)` in client world yards (`+X` North, `+Y` West).

    Raises:
        LayoutError: If `map_id` has no placement in `LAYOUT`.
    """
    placement = placement_of(map_id)
    world_x, world_y = lng_lat_to_world_yards(lng, lat)
    adt_x = world_x / ADT_SIZE_YARDS - placement.world_x
    adt_y = world_y / ADT_SIZE_YARDS - placement.world_y
    y_yd = (ADT_ORIGIN_INDEX - adt_x) * ADT_SIZE_YARDS
    x_yd = (ADT_ORIGIN_INDEX - adt_y) * ADT_SIZE_YARDS
    return (x_yd, y_yd)


def select_innkeepers(
    conn: psycopg.Connection[Any],
    *,
    stats: dict[str, int] | None = None,
) -> list[InnkeeperRow]:
    """Select innkeeper bind points from M1 `npcs` and `map_points` rows.

    Filters `npcs` by `category = 'service' AND (npc_flags & NpcFlag.INNKEEPER) <> 0`, joined to
    `map_points` of layer `services` by `npc_id`. Keeps the spawn with the smallest `(map_id, x_yd, y_yd)`
    after coordinate conversion per NPC and records the count of placed spawns. NPCs with no spawn on a
    placed map are skipped and counted in `stats["innkeepers_unplaced"]` when `stats` is provided.

    Args:
        conn: Open Postgres connection.
        stats: Optional dictionary updated with `innkeepers_unplaced`.

    Returns:
        List of :class:`InnkeeperRow` entries sorted by `npc_id`.
    """
    with conn.cursor() as cur:
        cur.execute(_SELECT_INNKEEPERS_SQL, (int(NpcFlag.INNKEEPER),))
        raw_rows = cur.fetchall()

    npc_meta: dict[int, tuple[str, str]] = {}
    placed_spawns: dict[int, list[tuple[int, float, float]]] = {}
    all_npc_ids: set[int] = set()

    for npc_id_raw, name_raw, faction_raw, map_id_raw, lng_raw, lat_raw in raw_rows:
        npc_id = int(npc_id_raw)
        all_npc_ids.add(npc_id)
        if npc_id not in npc_meta:
            npc_meta[npc_id] = (str(name_raw), str(faction_raw))
        map_id = int(map_id_raw)
        try:
            x_yd, y_yd = lng_lat_to_client_xy(map_id, float(lng_raw), float(lat_raw))
        except LayoutError:
            continue
        placed_spawns.setdefault(npc_id, []).append((map_id, x_yd, y_yd))

    result: list[InnkeeperRow] = []
    unplaced_count = 0
    for npc_id in sorted(all_npc_ids):
        spawns = placed_spawns.get(npc_id)
        if not spawns:
            unplaced_count += 1
            continue
        best_map_id, best_x, best_y = min(spawns)
        name, faction = npc_meta[npc_id]
        result.append(
            InnkeeperRow(
                npc_id=npc_id,
                name=name,
                faction=faction,
                map_id=best_map_id,
                x_yd=best_x,
                y_yd=best_y,
                spawn_count=len(spawns),
            )
        )

    if stats is not None:
        stats["innkeepers_unplaced"] = unplaced_count
    return result


def validate_snapshot(snapshot: Any, index: RouteIndex) -> dict[str, Any]:
    """Validate snapshot header fields and required containers against `index`.

    Args:
        snapshot: Decoded JSON value from the snapshot file.
        index: Validated :class:`RouteIndex` that referenced the snapshot.

    Returns:
        The validated snapshot dictionary.

    Raises:
        RouteDataInvalidError: If the snapshot format, version, metadata, or required sections are invalid.
    """
    if not isinstance(snapshot, dict):
        raise RouteDataInvalidError(["/snapshot: expected JSON object"])

    problems: list[str] = []
    if snapshot.get("format") != SNAPSHOT_FORMAT:
        problems.append(f"/format: expected {SNAPSHOT_FORMAT!r}, got {snapshot.get('format')!r}")
    version = snapshot.get("version")
    if isinstance(version, bool) or version != SNAPSHOT_VERSION:
        problems.append(f"/version: expected {SNAPSHOT_VERSION}, got {version!r}")
    if snapshot.get("build") != index.build:
        problems.append(f"/build: snapshot build {snapshot.get('build')!r} does not match index {index.build!r}")
    if isinstance(snapshot.get("curatedVersion"), bool) or snapshot.get("curatedVersion") != index.curated_version:
        problems.append("/curatedVersion: snapshot curatedVersion does not match index")
    if isinstance(snapshot.get("curatedRevision"), bool) or snapshot.get("curatedRevision") != index.curated_revision:
        problems.append("/curatedRevision: snapshot curatedRevision does not match index")

    for list_key in ("taxiNodes", "taxiPaths", "areas", "transportRoutes", "elevators"):
        if not isinstance(snapshot.get(list_key), list):
            problems.append(f"/{list_key}: expected array")

    constants = snapshot.get("constants")
    if not isinstance(constants, dict):
        problems.append("/constants: expected object")
    else:
        expected_const_keys = {camel for camel, _ in _CONSTANT_KEY_MAP}
        for camel, _ in _CONSTANT_KEY_MAP:
            entry = constants.get(camel)
            if not isinstance(entry, dict):
                problems.append(f"/constants/{camel}: expected object")
        for key in sorted(constants.keys()):
            if key not in expected_const_keys:
                problems.append(f"/constants/{key}: unknown constant")

    if not isinstance(snapshot.get("summary"), dict):
        problems.append("/summary: expected object")

    if problems:
        raise RouteDataInvalidError(problems)
    return snapshot


def build_snapshot_rows(snapshot: Mapping[str, Any]) -> dict[str, list[tuple[Any, ...]]]:
    """Map a validated snapshot document into parameter tuples for each migration 006 table.

    Args:
        snapshot: Validated snapshot JSON mapping.

    Returns:
        Mapping from table name to list of positional SQL parameter tuples.
    """
    taxi_nodes = [
        (
            node["id"],
            node["mapId"],
            node["name"],
            node["x"],
            node["y"],
            node["z"],
            node["rawFlags"],
            node["factionMask"],
            node["factionSource"],
            node["onGrid"],
        )
        for node in snapshot["taxiNodes"]
    ]

    taxi_paths = [
        (
            path["id"],
            path["from"],
            path["to"],
            path["costCopper"],
            path["fareIsEstimated"],
            path["lengthYd"],
            path["stopDelayS"],
            path["delayIsEstimated"],
        )
        for path in snapshot["taxiPaths"]
    ]

    taxi_path_points: list[tuple[Any, ...]] = []
    for path in snapshot["taxiPaths"]:
        path_id = path["id"]
        for node_index, point in enumerate(path["points"]):
            taxi_path_points.append(
                (
                    path_id,
                    node_index,
                    point[0],
                    point[1],
                    point[2],
                    point[3],
                    point[4],
                    point[5],
                )
            )

    areas = [
        (
            area["id"],
            area["mapId"],
            area["parentId"],
            area["name"],
            area["factionGroupMask"],
            area["flags"][0],
            area["flags"][1],
            area["minLevel"],
            area["maxLevel"],
            "none" if area["levelSource"] is None else area["levelSource"],
            area["levelIsEstimated"],
            area["levelFromAreaId"],
            area["hubFaction"],
            area["hubSource"],
            area["hubFromAreaId"],
            area["isSanctuary"],
        )
        for area in snapshot["areas"]
    ]

    transport_routes = [
        (
            route["key"],
            route["kind"],
            route["names"]["en"],
            route["names"]["es"],
            route["faction"],
            route["fareCopper"],
            route["fareIsEstimated"],
            route["minLevel"],
            route["taxiPathId"],
        )
        for route in snapshot["transportRoutes"]
    ]

    transport_stops: list[tuple[Any, ...]] = []
    transport_hops: list[tuple[Any, ...]] = []
    for route in snapshot["transportRoutes"]:
        route_key = route["key"]
        for stop_index, stop in enumerate(route["stops"]):
            transport_stops.append(
                (
                    route_key,
                    stop["key"],
                    stop_index,
                    stop["mapId"],
                    stop["x"],
                    stop["y"],
                    stop["z"],
                    stop["boardRadiusYd"],
                    stop["names"]["en"],
                    stop["names"]["es"],
                    stop["onGrid"],
                )
            )
        for hop in route["hops"]:
            transport_hops.append(
                (
                    route_key,
                    hop["from"],
                    hop["to"],
                    hop["rideS"],
                    hop["rideIsEstimated"],
                    hop["waitS"],
                    hop["waitIsEstimated"],
                )
            )

    elevators = [
        (
            elev["linkId"],
            elev["key"],
            elev["geometryHash"],
            elev["names"]["en"],
            elev["names"]["es"],
            elev["mapId"],
            elev["bottom"][0],
            elev["bottom"][1],
            elev["bottom"][2],
            elev["top"][0],
            elev["top"][1],
            elev["top"][2],
            elev["radiusYd"],
            elev["bidirectional"],
            elev["rideS"],
            elev["rideIsEstimated"],
            elev["waitS"],
            elev["waitIsEstimated"],
        )
        for elev in snapshot["elevators"]
    ]

    constants_obj = snapshot["constants"]
    route_constants = [
        (snake_key, constants_obj[camel_key]["value"], constants_obj[camel_key]["isEstimated"])
        for camel_key, snake_key in _CONSTANT_KEY_MAP
    ]

    rows: dict[str, list[tuple[Any, ...]]] = {
        "taxi_nodes": taxi_nodes,
        "taxi_paths": taxi_paths,
        "taxi_path_points": taxi_path_points,
        "areas": areas,
        "transport_routes": transport_routes,
        "transport_stops": transport_stops,
        "transport_hops": transport_hops,
        "elevators": elevators,
        "route_constants": route_constants,
    }
    return rows


def _require_route_migration(cur: psycopg.Cursor[Any]) -> None:
    """Verify migration 006 is applied, raising `MigrationMissingError` otherwise."""
    cur.execute(_CHECK_MIGRATION_SQL)
    row = cur.fetchone()
    if not row or not row[0]:
        raise MigrationMissingError(
            "table public.route_imports does not exist: apply migration 006 before running route-data-db"
        )


def replace_route_data(
    conn: psycopg.Connection[Any],
    index: RouteIndex,
    snapshot: dict[str, Any],
    innkeepers: list[InnkeeperRow],
    *,
    _check_migration: bool = True,
) -> dict[str, int]:
    """Replace all route-data tables of migration 006 in one transaction and upsert `route_imports`.

    Issues every `DELETE` (children before parents) before any `INSERT` (parents before children),
    then upserts `route_imports` (`ON CONFLICT (generation) DO UPDATE`). Every SQL value is passed
    as a bound parameter.

    Args:
        conn: Open Postgres connection.
        index: Validated :class:`RouteIndex`.
        snapshot: Validated snapshot JSON dictionary.
        innkeepers: Innkeeper bind points to insert into `route_innkeepers`.
        _check_migration: Whether to verify `public.route_imports` exists before writing.

    Returns:
        Dictionary of inserted row counts per table name.

    Raises:
        MigrationMissingError: If migration 006 (`public.route_imports`) is not applied.
    """
    table_rows = build_snapshot_rows(snapshot)
    innkeeper_tuples = [
        (row.npc_id, row.name, row.faction, row.map_id, row.x_yd, row.y_yd, row.spawn_count)
        for row in innkeepers
    ]
    insert_plan: tuple[tuple[str, str, list[tuple[Any, ...]]], ...] = (
        ("taxi_nodes", _INSERT_TAXI_NODES_SQL, table_rows["taxi_nodes"]),
        ("taxi_paths", _INSERT_TAXI_PATHS_SQL, table_rows["taxi_paths"]),
        ("taxi_path_points", _INSERT_TAXI_PATH_POINTS_SQL, table_rows["taxi_path_points"]),
        ("areas", _INSERT_AREAS_SQL, table_rows["areas"]),
        ("transport_routes", _INSERT_TRANSPORT_ROUTES_SQL, table_rows["transport_routes"]),
        ("transport_stops", _INSERT_TRANSPORT_STOPS_SQL, table_rows["transport_stops"]),
        ("transport_hops", _INSERT_TRANSPORT_HOPS_SQL, table_rows["transport_hops"]),
        ("elevators", _INSERT_ELEVATORS_SQL, table_rows["elevators"]),
        ("route_constants", _INSERT_ROUTE_CONSTANTS_SQL, table_rows["route_constants"]),
        ("route_innkeepers", _INSERT_ROUTE_INNKEEPERS_SQL, innkeeper_tuples),
    )

    with conn.transaction():
        with conn.cursor() as cur:
            if _check_migration:
                _require_route_migration(cur)
            for _, delete_sql in _DELETE_STATEMENTS:
                cur.execute(delete_sql)
            for _, insert_sql, rows in insert_plan:
                if rows:
                    cur.executemany(insert_sql, rows)
            cur.execute(
                _UPSERT_ROUTE_IMPORTS_SQL,
                (
                    index.generation,
                    index.build,
                    index.curated_version,
                    index.curated_revision,
                    index.snapshot.sha256,
                    json.dumps(snapshot["summary"], sort_keys=True),
                ),
            )

    counts = {table: len(rows) for table, _, rows in insert_plan}
    counts["route_imports"] = 1
    return counts


def run(tiles_dir: Path, database_url: str) -> RouteDataDbResult:
    """Load the current route-data generation into Postgres in one transaction.

    Reads `TILES_DIR/route/v1/index.json`, verifies every named file's size and SHA-256,
    selects M1 innkeepers, replaces the migration 006 tables in one transaction, and logs
    `route_data.db_load` (or `route_data.db_load_failed` on error).

    Args:
        tiles_dir: Root tiles directory (`TILES_DIR`).
        database_url: Postgres connection string (never logged).

    Returns:
        :class:`RouteDataDbResult` with generation id and row counts.

    Raises:
        RouteDataMissingError: If `route/v1/index.json` does not exist.
        RouteDataInvalidError: If a format, version, or hash check fails (every problem listed).
        MigrationMissingError: If migration 006 or migration 008 is not applied.
    """
    started = time.perf_counter()
    route_dir = tiles_dir / ROUTE_SUBDIR
    try:
        index = load_index(route_dir)
        snapshot_bytes = read_verified(route_dir, index.snapshot)
        try:
            raw_snapshot = json.loads(snapshot_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RouteDataInvalidError([f"/{index.snapshot.file}: invalid JSON ({exc})"]) from exc
        snapshot = validate_snapshot(raw_snapshot, index)
        for area_ref in index.areas:
            read_verified(route_dir, area_ref)

        innkeeper_stats: dict[str, int] = {}
        with psycopg.connect(database_url, connect_timeout=10) as conn:
            with conn.cursor() as cur:
                _require_route_migration(cur)
            require_display_baseline_column(conn)
            innkeepers = select_innkeepers(conn, stats=innkeeper_stats)
            with conn.transaction():
                row_counts = replace_route_data(conn, index, snapshot, innkeepers, _check_migration=False)
                display_baselines = sync_display_baselines(conn, _check_migration=False)

        innkeepers_unplaced = innkeeper_stats.get("innkeepers_unplaced", 0)
        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        telemetry.log(
            logging.INFO,
            "route_data.db_load",
            generation=index.generation,
            rows=row_counts,
            innkeepers=len(innkeepers),
            innkeepers_unplaced=innkeepers_unplaced,
            display_baselines=display_baselines,
            duration_ms=duration_ms,
        )
        result = RouteDataDbResult(
            generation=index.generation,
            rows=row_counts,
            innkeepers=len(innkeepers),
            innkeepers_unplaced=innkeepers_unplaced,
            display_baselines=display_baselines,
        )
        return result
    except Exception as exc:
        telemetry.log(
            logging.ERROR,
            "route_data.db_load_failed",
            err={"name": type(exc).__name__, "message": str(exc)},
        )
        raise
