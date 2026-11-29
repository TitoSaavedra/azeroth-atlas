"""Terrain import for one map: minimap tiles at the world's top zoom from the WDT MAID chunk, placed on the world grid,
the world pyramid rebuilt above them, and the row in `maps`. This module is the only place where wowread, the image
work, the database and the telemetry meet.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import traceback
from collections.abc import Iterator
from collections import Counter
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field
from typing import NamedTuple
from pathlib import Path

from wowread.adt import NO_LIQUID, read_liquid_cells
from wowread.errors import EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError
from wowread.listfile import Listfile, ensure_downloaded
from wowread.storage import CascStorage
from wowread.wdt import maid_index, parse_maid

from . import telemetry
from .maps import internal_name
from .maps_db import MapRow, upsert_map
from .pool import run_bounded
from .liquid import liquid_cell_count, water_cell_count
from .pyramid import build_pyramid
from .settings import Settings
from .tiles import MAX_ZOOM, MIN_ZOOM, TILE_SIZE, encode_minimap, tile_file
from .world import LAYOUT, Placement, placement_of, validate_layout, world_cell

LEGACY_TERRAIN_DIR = "terrain"  # the per-map pyramid of the walking skeleton, replaced by world/

LISTFILE_NAME = "community-listfile.csv"


class ImportFailedError(Exception):
    """Raised when a run cannot produce a consistent result: no tile was written, or some tiles failed.

    The `maps` row of the failed map is not touched."""


class AdtPlan(NamedTuple):
    """One ADT with a minimap, ready to read.

    Attributes:
        x: ADT column in the map's own numbering.
        y: ADT row in the map's own numbering.
        minimap_fdid: FileDataID of the minimap texture (the 8th MAID entry).
        root_fdid: FileDataID of the ADT root file, which holds the MH2O liquid chunk."""

    x: int
    y: int
    minimap_fdid: int
    root_fdid: int


@dataclass
class TerrainStats:
    """Counts of one map import, logged in the `terrain.summary` event.

    Attributes:
        adt_entries: Non-empty MAID entries of the WDT.
        without_minimap: ADTs whose MAID entry has no minimap texture.
        adts_with_liquid: ADT roots that carry an MH2O chunk.
        adts_without_liquid: ADT roots without an MH2O chunk (their tiles stay opaque).
        liquid_cells: Cells that hold any liquid, over all ADTs.
        transparent_cells: Cells that become transparent water.
        liquid_types: Cells per liquid type id, over all ADTs.
        liquid_errors: ADT roots whose liquid could not be read (a warning each).
        bounds: Min and max ADT column and row of the written tiles, or None before any tile.
        skipped: Tiles skipped with a warning.
        errors: Tiles that failed (the run then stops without the maps row).
        tiles_read: Minimap entries read from the client.
        tiles_written: Base tiles written at zoom 7.
        pyramid_written: Parent tiles written per zoom level."""
    adt_entries: int = 0
    without_minimap: int = 0
    adts_with_liquid: int = 0
    adts_without_liquid: int = 0
    liquid_cells: int = 0
    transparent_cells: int = 0
    liquid_types: Counter[int] = field(default_factory=Counter)  # cells per liquid type id, all ADTs of the run
    liquid_errors: int = 0
    tiles_read: int = 0
    tiles_written: int = 0
    skipped: int = 0
    errors: int = 0
    pyramid_written: dict[int, int] = field(default_factory=dict)
    bounds: tuple[int, int, int, int] | None = None  # min_x, max_x, min_y, max_y of the map's written ADTs


def run_import(settings: Settings, map_ids: list[int], *, write_db: bool) -> list[TerrainStats]:
    """Import each map in order into the shared world pyramid, then remove the old per-map folder.

    The old `terrain/` folder goes only after every map of the run succeeded, so a failed run never leaves the app with no
    tiles at all.

    Args:
        settings: Environment settings (client, tiles and cache folders, database URL).
        map_ids: Map ids to import, in order.
        write_db: When True, each map's `maps` row is upserted after its tiles are written.

    Returns:
        One `TerrainStats` per map, in the order of `map_ids`.

    Raises:
        ImportFailedError: If a map produced no tile or some tiles failed.
        LayoutError: If a map's ADTs fall outside its recorded footprint.
        wowread.errors.WowReadError: If the client cannot be read."""
    stats = [run_terrain(settings, map_id, write_db=write_db) for map_id in map_ids]
    remove_legacy_terrain(settings.tiles_dir)
    return stats


def remove_legacy_terrain(tiles_dir: Path) -> bool:
    """Delete the old per-map pyramid, `TILES_DIR/terrain`, which the world pyramid replaces.

    Args:
        tiles_dir: Root of the tile volume (`TILES_DIR`).

    Returns:
        True when there was a folder to delete, False when there was none."""
    legacy = tiles_dir / LEGACY_TERRAIN_DIR
    if not legacy.exists():
        return False
    with telemetry.step("legacy.remove", path=LEGACY_TERRAIN_DIR):
        shutil.rmtree(legacy)
    return True


def run_terrain(settings: Settings, map_id: int, *, write_db: bool) -> TerrainStats:
    """Import one map: its minimap tiles at zoom 7 on the world grid, the pyramid above them, and its `maps` row.

    Args:
        settings: Environment settings (client, tiles and cache folders, database URL).
        map_id: Map id to import (a key of `KNOWN_MAPS`).
        write_db: When True, upsert the `maps` row after the tiles are written.

    Returns:
        The counts of the run.

    Raises:
        UnknownMapError: If `map_id` is not a known map.
        LayoutError: If the layout table is invalid or an ADT falls outside its footprint.
        ImportFailedError: If no tile was written, some tiles failed, or `DATABASE_URL` is missing when writing the row.
        MissingFileError: If the WDT is not in the listfile."""
    name = internal_name(map_id)
    validate_layout(LAYOUT)
    placement = placement_of(map_id)
    stats = TerrainStats()
    with telemetry.step("import.terrain", map_id=map_id, map=name):
        # Open the client first so a wrong WOW_ROOT fails before anything is downloaded.
        with telemetry.step("casc.open", product=settings.wow_product):
            storage = CascStorage(settings.wow_root, settings.wow_product)
        with storage:
            listfile = _load_listfile(_ensure_listfile(settings), name)
            build = storage.build
            telemetry.log(logging.INFO, "casc.ready", build=build, product=settings.wow_product)
            plans, ekeys = _plan_tiles(storage, listfile, name, stats)
            for plan in plans:  # every ADT must sit inside the recorded footprint, or the layout is stale
                world_cell(placement, plan.x, plan.y)

            workers = max(1, min(os.cpu_count() or 1, 8))
            with ProcessPoolExecutor(max_workers=workers) as pool:
                base_tiles = _write_base_tiles(
                    pool,
                    storage=storage,
                    plans=plans,
                    ekeys=ekeys,
                    settings=settings,
                    placement=placement,
                    window=workers * 2,
                    stats=stats,
                )
                if not base_tiles:
                    raise ImportFailedError(f"no minimap tile was written for map {name}")
                stats.bounds = _bounds(base_tiles)
                touched = {world_cell(placement, x, y) for x, y in base_tiles}

                with telemetry.step("pyramid.build", zooms=f"{MAX_ZOOM - 1}..{MIN_ZOOM}", world_cells=len(touched)):
                    pyramid = build_pyramid(
                        pool,
                        tiles_dir=settings.tiles_dir,
                        touched=touched,
                        window=workers * 2,
                    )
                stats.pyramid_written = pyramid.written_per_zoom
                for zoom, x, y, error in pyramid.failures:
                    stats.errors += 1
                    _log_exception("tile.compose_failed", error, zoom=zoom, x=x, y=y)

        if stats.errors:
            raise ImportFailedError(f"{stats.errors} tile(s) failed; the maps row was not updated")

        if write_db:
            if settings.database_url is None:
                raise ImportFailedError("DATABASE_URL is not set")
            min_x, max_x, min_y, max_y = stats.bounds or (0, 0, 0, 0)
            row = MapRow(
                id=map_id,
                internal_name=name,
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
            )
            with telemetry.step("db.upsert", table="maps", map_id=map_id):
                upsert_map(settings.database_url, row)

        telemetry.log(
            logging.INFO,
            "terrain.summary",
            map_id=map_id,
            adt_entries=stats.adt_entries,
            without_minimap=stats.without_minimap,
            tiles_read=stats.tiles_read,
            tiles_written=stats.tiles_written,
            skipped=stats.skipped,
            errors=stats.errors,
            pyramid_written=stats.pyramid_written,
            adts_with_liquid=stats.adts_with_liquid,
            adts_without_liquid=stats.adts_without_liquid,
            liquid_cells=stats.liquid_cells,
            transparent_cells=stats.transparent_cells,
            liquid_types=dict(sorted(stats.liquid_types.items())),
            liquid_errors=stats.liquid_errors,
            db_written=write_db,
        )
    return stats


def _ensure_listfile(settings: Settings) -> Path:
    """Download the community listfile into the cache once, and return its path.

    Args:
        settings: Environment settings; `cache_dir` holds the listfile.

    Returns:
        Path of the cached listfile.

    Raises:
        OSError: If the cache cannot be written."""
    path = settings.cache_dir / "listfile" / LISTFILE_NAME
    with telemetry.step("listfile.ensure", cache_file=f"cache/listfile/{LISTFILE_NAME}"):
        was_cached = path.is_file() and path.stat().st_size > 0
        ensure_downloaded(path, headers=telemetry.outgoing_headers())
        telemetry.log(logging.INFO, "listfile.ready", from_cache=was_cached)
    return path


def _load_listfile(path: Path, map_name: str) -> Listfile:
    """Load the listfile entries of one map (paths under `world/maps/<name>/`).

    Args:
        path: Path of the cached listfile.
        map_name: Internal map name, for example `azeroth`.

    Returns:
        The listfile restricted to that map's paths."""
    prefix = f"world/maps/{map_name}/"
    with telemetry.step("listfile.load", prefix=prefix) as span:
        listfile = Listfile.load(path, path_filter=lambda lowered: lowered.startswith(prefix))
        span.set_attribute("entries", len(listfile))
        telemetry.log(logging.INFO, "listfile.loaded", entries=len(listfile))
    return listfile


def _plan_tiles(
    storage: CascStorage, listfile: Listfile, map_name: str, stats: TerrainStats
) -> tuple[list[AdtPlan], dict[int, bytes]]:
    """Read the WDT and plan one tile per ADT that has a resolvable minimap.

    Args:
        storage: Open CASC storage of the client.
        listfile: The listfile restricted to the map.
        map_name: Internal map name.
        stats: Counters of the run; updated in place.

    Returns:
        The planned ADTs, and the EKey of every minimap FileDataID that resolved.

    Raises:
        MissingFileError: If the WDT is not in the listfile.
        FormatError: If the WDT has no valid MAID chunk."""
    wdt_path = f"world/maps/{map_name}/{map_name}.wdt"
    wdt_fdid = listfile.fdid_of(wdt_path)
    if wdt_fdid is None:
        raise MissingFileError(f"{wdt_path} is not in the community listfile")
    with telemetry.step("wdt.read", path=wdt_path, file_data_id=wdt_fdid):
        records = parse_maid(storage.read_fdid(wdt_fdid))

    adt_pattern = re.compile(rf"^world/maps/{re.escape(map_name)}/{re.escape(map_name)}_(\d+)_(\d+)\.adt$")
    root_names = listfile.paths_of(record.root_adt for record in records if record is not None)
    plans: list[AdtPlan] = []
    with telemetry.step("adt.plan") as span:
        for index, record in enumerate(records):
            if record is None:
                continue
            stats.adt_entries += 1
            match = adt_pattern.match(root_names.get(record.root_adt, ""))
            if match is None:
                stats.skipped += 1
                telemetry.log(logging.WARNING, "adt.name_unknown", maid_index=index, root_file_data_id=record.root_adt)
                continue
            x, y = int(match.group(1)), int(match.group(2))
            if maid_index(x, y) != index:
                telemetry.log(logging.WARNING, "adt.maid_order_mismatch", maid_index=index, x=x, y=y)
            if not record.minimap_texture:
                stats.without_minimap += 1
                continue
            plans.append(AdtPlan(x, y, record.minimap_texture, record.root_adt))

        resolved = storage.locate_fdids({plan.minimap_fdid for plan in plans})
        unresolved = [plan for plan in plans if plan.minimap_fdid not in resolved]
        for plan in unresolved:
            stats.skipped += 1
            telemetry.log(
                logging.WARNING, "minimap.unresolved", x=plan.x, y=plan.y, file_data_id=plan.minimap_fdid
            )
        span.set_attribute("planned", len(plans))
    return [plan for plan in plans if plan.minimap_fdid in resolved], resolved


def _write_base_tiles(
    pool: ProcessPoolExecutor,
    *,
    storage: CascStorage,
    plans: list[AdtPlan],
    ekeys: dict[int, bytes],
    settings: Settings,
    placement: Placement,
    window: int,
    stats: TerrainStats,
) -> set[tuple[int, int]]:
    """Read the minimap blobs and the liquid of each ADT, and encode the zoom-7 tiles in the pool.

    Blobs and liquid are read in this process; encoding runs in the pool, with at most `window` jobs in flight.

    Args:
        pool: Process pool that encodes the tiles.
        storage: Open CASC storage of the client.
        plans: The planned ADTs.
        ekeys: EKey of each resolvable minimap FileDataID.
        settings: Environment settings; `tiles_dir` receives the tiles.
        placement: Where the map sits on the world grid.
        window: Maximum number of jobs in flight.
        stats: Counters of the run; updated in place.

    Returns:
        The map's own (column, row) of every ADT whose tile was written."""

    def jobs() -> Iterator[tuple[tuple[int, int], tuple[bytes, str, Sequence[int] | None]]]:
        """Yield the encode jobs: each ADT's minimap blob, destination and liquid, read in this process.

        Yields:
            ((map x, map y), (blob, destination, liquid cells or None)) per ADT whose minimap could be read."""
        for plan in plans:
            x, y, fdid = plan.x, plan.y, plan.minimap_fdid
            try:
                blob = storage.read_ekey(ekeys[fdid])
            except (EncryptedBlockError, MissingFileError) as exc:
                stats.skipped += 1
                telemetry.log(
                    logging.WARNING,
                    "tile.skipped",
                    x=x,
                    y=y,
                    file_data_id=fdid,
                    reason=type(exc).__name__,
                    message=str(exc),
                )
                continue
            except (FormatError, UnsupportedBlockError) as exc:
                stats.errors += 1
                _log_exception("tile.read_failed", exc, x=x, y=y, file_data_id=fdid)
                continue
            stats.tiles_read += 1
            liquid = _read_liquid(storage, plan, stats)
            world_x, world_y = world_cell(placement, x, y)
            destination = tile_file(settings.tiles_dir, MAX_ZOOM, world_x, world_y)
            yield (x, y), (blob, str(destination), liquid)

    base: set[tuple[int, int]] = set()
    for (x, y), future in run_bounded(pool, encode_minimap, jobs(), window=window):
        error = future.exception()
        if error is None:
            base.add((x, y))
            stats.tiles_written += 1
        else:
            stats.errors += 1
            _log_exception("tile.encode_failed", error, x=x, y=y)
    return base


def _read_liquid(storage: CascStorage, plan: AdtPlan, stats: TerrainStats) -> Sequence[int] | None:
    """Read the liquid cells of one ADT from its root file. A bad root is logged and the tile stays opaque.

    Args:
        storage: Open CASC storage of the client.
        plan: The ADT, with its root FileDataID.
        stats: Counters of the run; updated in place.

    Returns:
        The 128 x 128 liquid cells, or None when the ADT has no MH2O chunk or its root could not be read."""
    try:
        cells = read_liquid_cells(storage.read_fdid(plan.root_fdid))
    except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
        stats.liquid_errors += 1
        telemetry.log(
            logging.WARNING,
            "liquid.unreadable",
            x=plan.x,
            y=plan.y,
            file_data_id=plan.root_fdid,
            reason=type(exc).__name__,
            message=str(exc),
        )
        return None
    if cells is None:
        stats.adts_without_liquid += 1
        return None
    stats.adts_with_liquid += 1
    stats.liquid_cells += liquid_cell_count(cells)
    stats.transparent_cells += water_cell_count(cells)
    stats.liquid_types.update(cell for cell in cells if cell != NO_LIQUID)
    return cells


def _bounds(tiles: set[tuple[int, int]]) -> tuple[int, int, int, int]:
    """Return the bounding box of a set of tiles.

    Args:
        tiles: Tiles as (column, row), at least one.

    Returns:
        The minimum column, maximum column, minimum row and maximum row."""
    xs = [x for x, _ in tiles]
    ys = [y for _, y in tiles]
    return min(xs), max(xs), min(ys), max(ys)


def _log_exception(event: str, error: BaseException, **fields: object) -> None:
    """Log an error with its type, message, stack and the context fields, without raising.

    Args:
        event: Name of the log event.
        error: The exception to describe.
        **fields: Context fields to add to the log line (for example the tile coordinates)."""
    telemetry.log(
        logging.ERROR,
        event,
        error_type=type(error).__name__,
        error_message=str(error),
        stack="".join(traceback.format_exception(error)),
        **fields,
    )
