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
from collections.abc import Iterator, Mapping, Sequence
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field
from typing import NamedTuple
from pathlib import Path

from wowread.adt import (
    CHUNKS_PER_SIDE,
    NO_LIQUID,
    ChunkLiquid,
    parse_liquid_cells,
    parse_mh2o_chunks,
    read_liquid_depths,
    read_mh2o_chunks,
)
from wowread.errors import EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError
from wowread.listfile import Listfile, ensure_downloaded
from wowread.storage import CascStorage
from wowread.wdt import GRID_SIZE, iter_chunks, maid_index, parse_maid

from . import telemetry
from .dem import DEM_MAX_ZOOM, DEM_MIN_ZOOM, build_dem_pyramid, dem_tile_file, encode_dem_adt
from .hd_bake import extract_mdid
from .maps import internal_name, wdt_fdid
from .maps_db import MapRow, touch_map_imported_at, upsert_map
from .pool import run_bounded
from .liquid import (
    build_map_liquid_rgb_patches,
    liquid_cell_count,
    update_world_liquid_map,
    water_cell_count,
)
from .pyramid import build_pyramid
from .settings import Settings
from .tiles import MAX_ZOOM, MIN_ZOOM, TILE_SIZE, encode_hd_adt, tile_file
from .world import LAYOUT, Placement, WORLD_SIZE_ADT, placement_of, validate_layout, world_cell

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
        root_fdid: FileDataID of the ADT root file, which holds MH2O liquid, MCNR normals and MCCV vertex colors.
        tex0_fdid: FileDataID of the `_tex0.adt` file (the 4th MAID entry), or 0 when absent."""

    x: int
    y: int
    minimap_fdid: int
    root_fdid: int
    tex0_fdid: int = 0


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
        excluded: ADTs skipped because they sit in the placement's `excluded_adts` set.
        skipped: Tiles skipped with a warning.
        errors: Tiles that failed (the run then stops without the maps row).
        tiles_read: Minimap entries read from the client.
        tiles_written: Base tiles written at zoom 8 (4 per ADT).
        pyramid_written: Parent tiles written per zoom level."""
    adt_entries: int = 0
    excluded: int = 0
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


@dataclass
class DemStats:
    """Counts of one map DEM bake, logged in the `dem.summary` event.

    Attributes:
        adt_entries: Non-empty MAID entries of the WDT.
        excluded: ADTs skipped because they sit in the placement's `excluded_adts` set.
        without_root: ADTs whose MAID entry has no root `.adt` FileDataID.
        adts_read: Root `.adt` files read from CASC.
        dem_tiles_written: Zoom-7 Terrain-RGB PNG tiles written (1 per ADT).
        skipped: ADTs skipped with a warning (missing or encrypted root `.adt`).
        errors: ADTs or pyramid tiles that failed.
        dem_pyramid_written: Parent DEM tiles written per zoom level (`6..0`).
        bounds: Min and max ADT column and row of the written tiles, or None before any tile.
    """

    adt_entries: int = 0
    excluded: int = 0
    without_root: int = 0
    adts_read: int = 0
    dem_tiles_written: int = 0
    skipped: int = 0
    errors: int = 0
    dem_pyramid_written: dict[int, int] = field(default_factory=dict)
    bounds: tuple[int, int, int, int] | None = None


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
    """Import one map: Full HD 1024 x 1024 ADTs as 2 x 2 zoom-8 tiles on the world grid, the pyramid above them, and its `maps` row.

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
            plans, ekeys = _plan_tiles(storage, listfile, name, placement, stats)
            for plan in plans:  # every ADT must sit inside the recorded footprint, or the layout is stale
                world_cell(placement, plan.x, plan.y)

            workers = max(1, min(os.cpu_count() or 1, 8))
            adt_chunks: dict[tuple[int, int], Sequence[ChunkLiquid | None]] = {}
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
                    adt_chunks=adt_chunks,
                )
                if not base_tiles:
                    raise ImportFailedError(f"no minimap tile was written for map {name}")
                stats.bounds = _bounds(base_tiles)
                touched = {
                    (world_x * 2 + dx, world_y * 2 + dy)
                    for x, y in base_tiles
                    for world_x, world_y in (world_cell(placement, x, y),)
                    for dy in (0, 1)
                    for dx in (0, 1)
                }

                with telemetry.step("pyramid.build", zooms=f"{MAX_ZOOM - 1}..{MIN_ZOOM}", z8_tiles=len(touched)):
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

        with telemetry.step("liquid_map.build", adts=len(adt_chunks)):
            liquid_patches = build_map_liquid_rgb_patches(adt_chunks, placement)
        with telemetry.step("liquid_map.write", patches=len(liquid_patches)):
            liquid_map_path = update_world_liquid_map(settings.tiles_dir, WORLD_SIZE_ADT, liquid_patches)
            telemetry.log(
                logging.INFO,
                "liquid_map.written",
                path=str(liquid_map_path),
                patches=len(liquid_patches),
            )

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
            excluded=stats.excluded,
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


def run_liquids(settings: Settings, map_id: int, *, write_db: bool = True) -> Path:
    """Rebuild `world/liquids.png` RGB category-and-flow patches for one map using only root ADT `MH2O` chunks.

    Reads the WDT `MAID` and each root ADT's `MH2O` chunk without decoding BLP textures, baking terrain tiles, or
    rebuilding the tile pyramid. When `write_db` is True and the `maps` row exists, `imported_at` is bumped to `now()`
    to invalidate browser `?v=` cache-busting.

    Args:
        settings: Environment settings (client, tiles and cache folders, database URL).
        map_id: Map id to process (a key of `KNOWN_MAPS`).
        write_db: When True, update `imported_at = now()` on the `maps` row if it exists.

    Returns:
        Path to the updated `world/liquids.png` file.

    Raises:
        UnknownMapError: If `map_id` is not a known map.
        LayoutError: If the layout table is invalid or an ADT falls outside its footprint.
        ImportFailedError: If `DATABASE_URL` is missing when `write_db` is True, or no root ADT could be planned.
        MissingFileError: If the WDT is not in the listfile."""
    name = internal_name(map_id)
    validate_layout(LAYOUT)
    placement = placement_of(map_id)
    empty_chunks: tuple[ChunkLiquid | None, ...] = (None,) * (CHUNKS_PER_SIDE * CHUNKS_PER_SIDE)

    with telemetry.step("import.liquids", map_id=map_id, map=name):
        with telemetry.step("casc.open", product=settings.wow_product):
            storage = CascStorage(settings.wow_root, settings.wow_product)
        adt_chunks: dict[tuple[int, int], Sequence[ChunkLiquid | None]] = {}
        adts_with_mh2o = 0
        adts_errors = 0
        with storage:
            listfile = _load_listfile(_ensure_listfile(settings), name)
            telemetry.log(logging.INFO, "casc.ready", build=storage.build, product=settings.wow_product)
            wdt_path = f"world/maps/{name}/{name}.wdt"
            resolved_wdt_fdid = _resolve_wdt_fdid(map_id, name, listfile)
            with telemetry.step("wdt.read", path=wdt_path, file_data_id=resolved_wdt_fdid):
                records = parse_maid(storage.read_fdid(resolved_wdt_fdid))

            adt_pattern = re.compile(rf"^world/maps/{re.escape(name)}/{re.escape(name)}_(\d+)_(\d+)\.adt$")
            root_names = listfile.paths_of(record.root_adt for record in records if record is not None and record.root_adt)
            root_adts: list[tuple[int, int, int]] = []
            excluded_count = 0
            for index, record in enumerate(records):
                if record is None or not record.root_adt:
                    continue
                x, y = _resolve_adt_coords(index, record.root_adt, root_names, adt_pattern)
                if (x, y) in placement.excluded_adts:
                    excluded_count += 1
                    continue
                world_cell(placement, x, y)
                root_adts.append((x, y, record.root_adt))
            if excluded_count:
                telemetry.log(logging.INFO, "adt.excluded", map_id=map_id, count=excluded_count)

            if not root_adts:
                raise ImportFailedError(f"no root ADT found in WDT for map {name}")

            with telemetry.step("liquids.read_mh2o", root_adts=len(root_adts)):
                for x, y, root_fdid in root_adts:
                    try:
                        root_bytes = storage.read_fdid(root_fdid)
                        chunks = read_mh2o_chunks(root_bytes)
                    except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
                        adts_errors += 1
                        telemetry.log(
                            logging.WARNING,
                            "liquid.unreadable",
                            x=x,
                            y=y,
                            file_data_id=root_fdid,
                            reason=type(exc).__name__,
                            message=str(exc),
                        )
                        continue
                    if chunks is None:
                        adt_chunks[(x, y)] = empty_chunks
                    else:
                        adts_with_mh2o += 1
                        adt_chunks[(x, y)] = chunks

        with telemetry.step("liquid_map.build", adts=len(adt_chunks)):
            liquid_patches = build_map_liquid_rgb_patches(adt_chunks, placement)
        with telemetry.step("liquid_map.write", patches=len(liquid_patches)):
            liquid_map_path = update_world_liquid_map(settings.tiles_dir, WORLD_SIZE_ADT, liquid_patches)

        db_touched = False
        if write_db:
            if settings.database_url is None:
                raise ImportFailedError("DATABASE_URL is not set")
            with telemetry.step("db.touch_imported_at", table="maps", map_id=map_id):
                db_touched = touch_map_imported_at(settings.database_url, map_id)

        telemetry.log(
            logging.INFO,
            "liquids.summary",
            map_id=map_id,
            adts_total=len(adt_chunks),
            adts_with_mh2o=adts_with_mh2o,
            liquid_errors=adts_errors,
            patches=len(liquid_patches),
            path=str(liquid_map_path),
            db_written=write_db,
            db_row_updated=db_touched,
        )
    return liquid_map_path


def run_dem_maps(settings: Settings, map_ids: list[int], *, write_db: bool = True) -> list[DemStats]:
    """Bake Terrain-RGB DEM tiles (`z7..z0`) for each map in order.

    Args:
        settings: Environment settings (client, tiles and cache folders, database URL).
        map_ids: Map ids to process, in order.
        write_db: When True, each map's `maps.imported_at` timestamp is refreshed after its DEM tiles are written.

    Returns:
        One `DemStats` per map, in the order of `map_ids`.

    Raises:
        UnknownMapError: If any id in `map_ids` is not a known map.
        LayoutError: If the layout table is invalid or an ADT falls outside its footprint.
        ImportFailedError: If a map produced no DEM tile, some tiles failed, or `DATABASE_URL` is missing.
        MissingFileError: If a map's WDT is not in the listfile.
    """
    return [run_dem(settings, map_id, write_db=write_db) for map_id in map_ids]


def run_dem(settings: Settings, map_id: int, *, write_db: bool = True) -> DemStats:
    """Bake Terrain-RGB DEM tiles (`z7..z0`) for one map from root ADT `MCNK`/`MCVT` heights.

    Reads the WDT `MAID` chunk, filters `placement.excluded_adts`, reads each root `.adt`, bakes `512 x 512`
    Terrain-RGB PNGs at zoom 7 (`TILES_DIR/dem/7/{wx}/{wy}.png`) in a process pool, and rebuilds touched `z6..z0`
    ancestors via `build_dem_pyramid`. When `write_db` is True and the `maps` row exists, `imported_at` is bumped
    to `now()` so browser `?v=` cache-busting invalidates.

    Args:
        settings: Environment settings (client, tiles and cache folders, database URL).
        map_id: Map id to process (a key of `KNOWN_MAPS`).
        write_db: When True, update `imported_at = now()` on the `maps` row if it exists.

    Returns:
        Counts and bounds of the DEM run.

    Raises:
        UnknownMapError: If `map_id` is not a known map.
        LayoutError: If the layout table is invalid or an ADT falls outside its footprint.
        ImportFailedError: If no DEM tile was written, any tile failed, or `DATABASE_URL` is missing when `write_db` is True.
        MissingFileError: If the WDT is not in the listfile.
    """
    name = internal_name(map_id)
    validate_layout(LAYOUT)
    placement = placement_of(map_id)
    stats = DemStats()

    with telemetry.step("import.dem", map_id=map_id, map=name):
        with telemetry.step("casc.open", product=settings.wow_product):
            storage = CascStorage(settings.wow_root, settings.wow_product)
        with storage:
            listfile = _load_listfile(_ensure_listfile(settings), name)
            telemetry.log(logging.INFO, "casc.ready", build=storage.build, product=settings.wow_product)
            wdt_path = f"world/maps/{name}/{name}.wdt"
            resolved_wdt_fdid = _resolve_wdt_fdid(map_id, name, listfile)
            with telemetry.step("wdt.read", path=wdt_path, file_data_id=resolved_wdt_fdid):
                records = parse_maid(storage.read_fdid(resolved_wdt_fdid))

            adt_pattern = re.compile(rf"^world/maps/{re.escape(name)}/{re.escape(name)}_(\d+)_(\d+)\.adt$")
            root_names = listfile.paths_of(record.root_adt for record in records if record is not None and record.root_adt)
            root_adts: list[tuple[int, int, int]] = []
            with telemetry.step("dem.plan") as span:
                for index, record in enumerate(records):
                    if record is None:
                        continue
                    stats.adt_entries += 1
                    x, y = _resolve_adt_coords(index, record.root_adt, root_names, adt_pattern)
                    if (x, y) in placement.excluded_adts:
                        stats.excluded += 1
                        continue
                    if not record.root_adt:
                        stats.without_root += 1
                        continue
                    world_cell(placement, x, y)
                    root_adts.append((x, y, record.root_adt))
                if stats.excluded:
                    telemetry.log(logging.INFO, "adt.excluded", map_id=map_id, count=stats.excluded)
                span.set_attribute("planned", len(root_adts))

            if not root_adts:
                raise ImportFailedError(f"no root ADT found in WDT for map {name}")

            workers = max(1, min(os.cpu_count() or 1, 8))
            base_adts: set[tuple[int, int]] = set()
            touched_z7: set[tuple[int, int]] = set()

            def jobs() -> Iterator[tuple[tuple[int, int, int, int], tuple[bytes, str, float | None]]]:
                """Read each planned root `.adt` and yield `(coords, (root_bytes, destination, min_terrain_z))` jobs.

                Yields:
                    `((x, y, world_x, world_y), (root_bytes, destination, min_terrain_z))` for every readable root `.adt`.
                """
                for x, y, root_fdid in root_adts:
                    try:
                        root_bytes = storage.read_fdid(root_fdid)
                    except (EncryptedBlockError, MissingFileError) as exc:
                        stats.skipped += 1
                        telemetry.log(
                            logging.WARNING,
                            "dem.adt_skipped",
                            x=x,
                            y=y,
                            file_data_id=root_fdid,
                            reason=type(exc).__name__,
                            message=str(exc),
                        )
                        continue
                    except (FormatError, UnsupportedBlockError) as exc:
                        stats.errors += 1
                        _log_exception("dem.read_failed", exc, x=x, y=y, file_data_id=root_fdid)
                        continue
                    stats.adts_read += 1
                    world_x, world_y = world_cell(placement, x, y)
                    destination = str(dem_tile_file(settings.tiles_dir, DEM_MAX_ZOOM, world_x, world_y))
                    yield (x, y, world_x, world_y), (root_bytes, destination, placement.min_terrain_z)

            with ProcessPoolExecutor(max_workers=workers) as pool:
                with telemetry.step("dem.encode_z7", planned=len(root_adts)):
                    for (x, y, world_x, world_y), future in run_bounded(pool, encode_dem_adt, jobs(), window=workers * 2):
                        error = future.exception()
                        if error is None:
                            base_adts.add((x, y))
                            touched_z7.add((world_x, world_y))
                            stats.dem_tiles_written += 1
                        else:
                            stats.errors += 1
                            _log_exception("dem.encode_failed", error, x=x, y=y)

                if not touched_z7:
                    raise ImportFailedError(f"no DEM tile was written for map {name}")
                stats.bounds = _bounds(base_adts)
                telemetry.log(
                    logging.INFO,
                    "dem_tiles_written",
                    map_id=map_id,
                    dem_tiles_written=stats.dem_tiles_written,
                    skipped=stats.skipped,
                    errors=stats.errors,
                )

                with telemetry.step("dem_pyramid.build", zooms=f"{DEM_MAX_ZOOM - 1}..{DEM_MIN_ZOOM}", z7_tiles=len(touched_z7)):
                    stats.dem_pyramid_written = build_dem_pyramid(
                        settings.tiles_dir,
                        touched_z7,
                        pool,
                        window=workers * 2,
                    )
                telemetry.log(
                    logging.INFO,
                    "dem_pyramid_written",
                    map_id=map_id,
                    dem_pyramid_written=stats.dem_pyramid_written,
                    total=sum(stats.dem_pyramid_written.values()),
                )

        if stats.errors:
            raise ImportFailedError(f"{stats.errors} DEM tile(s) failed; the maps row was not updated")

        db_touched = False
        if write_db:
            if settings.database_url is None:
                raise ImportFailedError("DATABASE_URL is not set")
            with telemetry.step("db.touch_imported_at", table="maps", map_id=map_id):
                db_touched = touch_map_imported_at(settings.database_url, map_id)

        telemetry.log(
            logging.INFO,
            "dem.summary",
            map_id=map_id,
            adt_entries=stats.adt_entries,
            excluded=stats.excluded,
            without_root=stats.without_root,
            adts_read=stats.adts_read,
            dem_tiles_written=stats.dem_tiles_written,
            skipped=stats.skipped,
            errors=stats.errors,
            dem_pyramid_written=stats.dem_pyramid_written,
            db_written=write_db,
            db_row_updated=db_touched,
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


def _resolve_wdt_fdid(map_id: int, map_name: str, listfile: Listfile) -> int:
    """Resolve the WDT FileDataID from the community listfile or the known-WDT table.

    Args:
        map_id: Numeric map id.
        map_name: Internal map directory name.
        listfile: Listfile restricted to the map.

    Returns:
        The WDT FileDataID.

    Raises:
        MissingFileError: If the WDT is neither in the listfile nor in `KNOWN_WDT_FDIDS`."""
    wdt_path = f"world/maps/{map_name}/{map_name}.wdt"
    resolved = listfile.fdid_of(wdt_path)
    if resolved is None:
        resolved = wdt_fdid(map_id)
    if resolved is None:
        raise MissingFileError(f"{wdt_path} is not in the community listfile")
    return resolved


def _resolve_adt_coords(
    index: int,
    root_fdid: int,
    root_names: Mapping[int, str],
    adt_pattern: re.Pattern[str],
) -> tuple[int, int]:
    """Determine `(x, y)` of an ADT slot from its listfile name, or fall back to its MAID grid index.

    Args:
        index: Slot index `y * 64 + x` in the WDT MAID chunk.
        root_fdid: FileDataID of the ADT root file (may be 0).
        root_names: Reverse map of root FileDataID to listfile path.
        adt_pattern: Compiled regex matching `<name>_<x>_<y>.adt`.

    Returns:
        The ADT `(x, y)` coordinates in the map's own numbering."""
    match = adt_pattern.match(root_names.get(root_fdid, "")) if root_fdid else None
    if match is not None:
        x, y = int(match.group(1)), int(match.group(2))
        if maid_index(x, y) != index:
            telemetry.log(logging.WARNING, "adt.maid_order_mismatch", maid_index=index, x=x, y=y)
        return x, y
    return index % GRID_SIZE, index // GRID_SIZE


def _plan_tiles(
    storage: CascStorage,
    listfile: Listfile,
    map_name: str,
    placement: Placement,
    stats: TerrainStats,
) -> tuple[list[AdtPlan], dict[int, bytes]]:
    """Read the WDT and plan one tile per non-excluded ADT that has a resolvable minimap.

    Resolves each ADT's `(x, y)` from the listfile name when available, falling back to `(index % 64, index // 64)`
    from the WDT `MAID` grid so maps absent from the community listfile still plan cleanly.

    Args:
        storage: Open CASC storage of the client.
        listfile: The listfile restricted to the map.
        map_name: Internal map name.
        placement: Placement of the map, providing `map_id` and `excluded_adts`.
        stats: Counters of the run; updated in place.

    Returns:
        The planned ADTs, and the EKey of every minimap FileDataID that resolved.

    Raises:
        MissingFileError: If the WDT cannot be resolved from the listfile or `KNOWN_WDT_FDIDS`.
        FormatError: If the WDT has no valid MAID chunk."""
    wdt_path = f"world/maps/{map_name}/{map_name}.wdt"
    resolved_wdt_fdid = _resolve_wdt_fdid(placement.map_id, map_name, listfile)
    with telemetry.step("wdt.read", path=wdt_path, file_data_id=resolved_wdt_fdid):
        records = parse_maid(storage.read_fdid(resolved_wdt_fdid))

    adt_pattern = re.compile(rf"^world/maps/{re.escape(map_name)}/{re.escape(map_name)}_(\d+)_(\d+)\.adt$")
    root_names = listfile.paths_of(record.root_adt for record in records if record is not None and record.root_adt)
    plans: list[AdtPlan] = []
    with telemetry.step("adt.plan") as span:
        for index, record in enumerate(records):
            if record is None:
                continue
            stats.adt_entries += 1
            x, y = _resolve_adt_coords(index, record.root_adt, root_names, adt_pattern)
            if (x, y) in placement.excluded_adts:
                stats.excluded += 1
                continue
            if not record.minimap_texture:
                stats.without_minimap += 1
                continue
            plans.append(AdtPlan(x, y, record.minimap_texture, record.root_adt, record.tex0_adt))

        if stats.excluded:
            telemetry.log(logging.INFO, "adt.excluded", map_id=placement.map_id, count=stats.excluded)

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
    adt_chunks: dict[tuple[int, int], Sequence[ChunkLiquid | None]] | None = None,
) -> set[tuple[int, int]]:
    """Read `_tex0.adt`, root `.adt`, diffuse BLPs, and minimap fallback, then encode the 2 x 2 zoom-8 tiles in the pool.

    All CASC reads and local BLP caching run in this process; Full HD baking and WebP encoding run in the worker pool,
    with at most `window` jobs in flight.

    Args:
        pool: Process pool that encodes the tiles.
        storage: Open CASC storage of the client.
        plans: The planned ADTs.
        ekeys: EKey of each resolvable minimap FileDataID.
        settings: Environment settings; `tiles_dir` receives the tiles.
        placement: Where the map sits on the world grid.
        window: Maximum number of jobs in flight.
        stats: Counters of the run; updated in place.
        adt_chunks: Optional map populated in place with `(x, y) -> 256 ChunkLiquid | None` per ADT with MH2O.

    Returns:
        The map's own (column, row) of every ADT whose zoom-8 tiles were written."""
    blp_cache: dict[int, bytes] = {}
    failed_blps: set[int] = set()
    empty_chunks: tuple[ChunkLiquid | None, ...] = (None,) * (CHUNKS_PER_SIDE * CHUNKS_PER_SIDE)

    def jobs() -> Iterator[
        tuple[
            tuple[int, int],
            tuple[
                bytes | None,
                bytes | None,
                dict[int, bytes],
                bytes | None,
                dict[tuple[int, int], str],
                Sequence[int] | None,
                Sequence[int] | None,
                float | None,
                tuple[float, float] | None,
            ],
        ]
    ]:
        """Yield the Full HD encode jobs read in this process.

        Yields:
            ((map x, map y), (tex0_bytes, root_bytes, textures_rgb, fallback_minimap_blp, destinations_2x2, liquid,
            liquid_depths, min_terrain_z, mccv_void_fade)) per ADT that can be baked or decoded from its minimap
            fallback."""
        for plan in plans:
            x, y, fdid = plan.x, plan.y, plan.minimap_fdid
            root_bytes, liquid, liquid_depths, chunk_liquids = _read_root_and_liquid(storage, plan, stats)
            tex0_bytes, textures_rgb = _read_tex0_and_textures(storage, plan, blp_cache, failed_blps)

            fallback_minimap_blp: bytes | None = None
            try:
                fallback_minimap_blp = storage.read_ekey(ekeys[fdid])
                stats.tiles_read += 1
            except (EncryptedBlockError, MissingFileError) as exc:
                if tex0_bytes is None or root_bytes is None:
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
                telemetry.log(
                    logging.WARNING,
                    "tile.minimap_fallback_skipped",
                    x=x,
                    y=y,
                    file_data_id=fdid,
                    reason=type(exc).__name__,
                    message=str(exc),
                )
            except (FormatError, UnsupportedBlockError) as exc:
                if tex0_bytes is None or root_bytes is None:
                    stats.errors += 1
                    _log_exception("tile.read_failed", exc, x=x, y=y, file_data_id=fdid)
                    continue
                telemetry.log(
                    logging.WARNING,
                    "tile.minimap_fallback_failed",
                    x=x,
                    y=y,
                    file_data_id=fdid,
                    reason=type(exc).__name__,
                    message=str(exc),
                )

            world_x, world_y = world_cell(placement, x, y)
            if adt_chunks is not None:
                adt_chunks[(x, y)] = chunk_liquids if chunk_liquids is not None else empty_chunks
            destinations_2x2 = {
                (dx, dy): str(tile_file(settings.tiles_dir, MAX_ZOOM, world_x * 2 + dx, world_y * 2 + dy))
                for dy in (0, 1)
                for dx in (0, 1)
            }
            yield (x, y), (
                tex0_bytes,
                root_bytes,
                textures_rgb,
                fallback_minimap_blp,
                destinations_2x2,
                liquid,
                liquid_depths,
                placement.min_terrain_z,
                placement.mccv_void_fade,
            )

    base: set[tuple[int, int]] = set()
    for (x, y), future in run_bounded(pool, encode_hd_adt, jobs(), window=window):
        error = future.exception()
        if error is None:
            base.add((x, y))
            stats.tiles_written += 4
        else:
            stats.errors += 1
            _log_exception("tile.encode_failed", error, x=x, y=y)
    return base


def _read_root_and_liquid(
    storage: CascStorage,
    plan: AdtPlan,
    stats: TerrainStats,
) -> tuple[bytes | None, Sequence[int] | None, Sequence[int] | None, list[ChunkLiquid | None] | None]:
    """Read an ADT root file once and extract its 128 x 128 cells, liquid depths, and 256 per-chunk MH2O summaries.

    Args:
        storage: Open CASC storage of the client.
        plan: The ADT plan, with `root_fdid`.
        stats: Counters of the run; updated in place.

    Returns:
        `(root_bytes, liquid_cells, liquid_depths, chunk_liquids)` where liquid elements are None when missing/unreadable
        or when the ADT has no MH2O chunk."""
    if not plan.root_fdid:
        stats.adts_without_liquid += 1
        return None, None, None, None
    try:
        root_bytes = storage.read_fdid(plan.root_fdid)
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
        return None, None, None, None
    try:
        mh2o_payload = next((payload for cid, payload in iter_chunks(root_bytes) if cid == "MH2O"), None)
        if mh2o_payload is None:
            stats.adts_without_liquid += 1
            return root_bytes, None, None, None
        cells = parse_liquid_cells(mh2o_payload)
        depths = read_liquid_depths(root_bytes)
        chunk_liquids = parse_mh2o_chunks(mh2o_payload)
    except FormatError as exc:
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
        return root_bytes, None, None, None
    stats.adts_with_liquid += 1
    stats.liquid_cells += liquid_cell_count(cells)
    stats.transparent_cells += water_cell_count(cells)
    stats.liquid_types.update(cell for cell in cells if cell != NO_LIQUID)
    return root_bytes, cells, depths, chunk_liquids


def _read_tex0_and_textures(
    storage: CascStorage,
    plan: AdtPlan,
    blp_cache: dict[int, bytes],
    failed_blps: set[int],
) -> tuple[bytes | None, dict[int, bytes]]:
    """Read `_tex0.adt` and populate `blp_cache` with any newly seen local `MDID` BLP textures.

    Args:
        storage: Open CASC storage of the client.
        plan: The ADT plan, with `tex0_fdid`.
        blp_cache: Shared in-memory cache mapping BLP FileDataIDs to raw BLP bytes.
        failed_blps: Set of BLP FileDataIDs already known to be missing locally or unreadable.

    Returns:
        `(tex0_bytes, textures_rgb)` where `textures_rgb` holds only the subset of `blp_cache` used by this ADT."""
    if not plan.tex0_fdid:
        return None, {}
    try:
        tex0_bytes = storage.read_fdid(plan.tex0_fdid)
    except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
        telemetry.log(
            logging.WARNING,
            "tex0.unreadable",
            x=plan.x,
            y=plan.y,
            file_data_id=plan.tex0_fdid,
            reason=type(exc).__name__,
            message=str(exc),
        )
        return None, {}
    try:
        mdid = extract_mdid(tex0_bytes)
    except FormatError as exc:
        telemetry.log(
            logging.WARNING,
            "tex0.invalid_mdid",
            x=plan.x,
            y=plan.y,
            file_data_id=plan.tex0_fdid,
            reason=type(exc).__name__,
            message=str(exc),
        )
        return None, {}

    missing = [fdid for fdid in dict.fromkeys(mdid) if fdid != 0 and fdid not in blp_cache and fdid not in failed_blps]
    if missing:
        local_ekeys = storage.locate_local_fdids(missing)
        for fdid in missing:
            ekey = local_ekeys.get(fdid)
            if ekey is None:
                failed_blps.add(fdid)
                telemetry.log(logging.WARNING, "hd_texture.missing_local", file_data_id=fdid)
                continue
            try:
                blp_cache[fdid] = storage.read_ekey(ekey)
            except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
                failed_blps.add(fdid)
                telemetry.log(
                    logging.WARNING,
                    "hd_texture.unreadable",
                    file_data_id=fdid,
                    reason=type(exc).__name__,
                    message=str(exc),
                )

    textures_rgb = {fdid: blp_cache[fdid] for fdid in mdid if fdid in blp_cache}
    return tex0_bytes, textures_rgb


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
