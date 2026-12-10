"""Coordinate conversions between WoW world yards, stitched world plane, and PostGIS EPSG:4326."""

from __future__ import annotations

import math
from collections.abc import Iterable

from wowread.wmo import ADT_SIZE_YARDS

from .world import LAYOUT, WORLD_SIZE_ADT, LayoutError, Placement, placement_of

MAX_WEB_MERCATOR_LAT: float = 85.0511287798066
ADT_ORIGIN_INDEX: float = 32.0


def wow_to_adt_coords(wow_x: float, wow_y: float) -> tuple[float, float]:
    """Convert WoW continent coordinates `(wow_x, wow_y)` in yards to fractional map-local ADT coordinates.

    In WoW continent coordinates, `+X` points North, `+Y` points West, and `(0, 0)` sits at ADT `(32, 32)`.
    Fractional ADT coordinates increase East (`adt_x`) and South (`adt_y`), matching `modf_to_world_coords`.

    Args:
        wow_x: WoW North/South coordinate in yards (`+X` North).
        wow_y: WoW West/East coordinate in yards (`+Y` West).

    Returns:
        Tuple `(adt_x, adt_y)` in map-local fractional ADT cells.
    """
    adt_x = ADT_ORIGIN_INDEX - wow_y / ADT_SIZE_YARDS
    adt_y = ADT_ORIGIN_INDEX - wow_x / ADT_SIZE_YARDS
    return (adt_x, adt_y)


def wow_to_world_uv(
    map_id: int,
    wow_x: float,
    wow_y: float,
    *,
    layout: Iterable[Placement] = LAYOUT,
    world_size_adt: int = WORLD_SIZE_ADT,
) -> tuple[float, float]:
    """Convert WoW continent coordinates into normalized `(u, v)` coordinates on the stitched world grid.

    Args:
        map_id: Numeric WoW continent map ID (for example `0`, `1`, or `2991`).
        wow_x: WoW North/South coordinate in yards (`+X` North).
        wow_y: WoW West/East coordinate in yards (`+Y` West).
        layout: World placement table. Defaults to `LAYOUT`.
        world_size_adt: Side length of the stitched world grid in ADTs. Defaults to `WORLD_SIZE_ADT`.

    Returns:
        Normalized `(world_u, world_v)` in `[0, 1]` where `u` increases East and `v` increases South.

    Raises:
        LayoutError: If `map_id` is not present in `layout`.
        ValueError: If `world_size_adt` is not positive.
    """
    if world_size_adt <= 0:
        raise ValueError(f"world_size_adt must be positive, got {world_size_adt}")
    placement = placement_of(map_id, layout)
    adt_x, adt_y = wow_to_adt_coords(wow_x, wow_y)
    world_u = (adt_x + placement.world_x) / float(world_size_adt)
    world_v = (adt_y + placement.world_y) / float(world_size_adt)
    return (world_u, world_v)


def world_uv_to_lng_lat(world_u: float, world_v: float) -> tuple[float, float]:
    """Project normalized stitched-world `(u, v)` into PostGIS EPSG:4326 `(lng, lat)` via inverse Web Mercator.

    This is the exact algebraic inverse of `lngLatToWorldYards` in `apps/web/src/lib/world-view.ts`.

    Args:
        world_u: Horizontal normalized coordinate in `[0, 1]` (`0` West, `1` East).
        world_v: Vertical normalized coordinate in `[0, 1]` (`0` North, `1` South).

    Returns:
        Tuple `(lng, lat)` in degrees.
    """
    lng = world_u * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * world_v))))
    return (lng, lat)


def lng_lat_to_world_yards(
    lng: float,
    lat: float,
    *,
    world_size_adt: int = WORLD_SIZE_ADT,
) -> tuple[float, float]:
    """Project PostGIS EPSG:4326 `(lng, lat)` into engine world coordinates in yards (`[world_x, world_y]`).

    Matches `lngLatToWorldYards` in `apps/web/src/lib/world-view.ts`.

    Args:
        lng: Longitude in degrees (`-180..180`).
        lat: Latitude in degrees (clamped to `[-MAX_WEB_MERCATOR_LAT, MAX_WEB_MERCATOR_LAT]`).
        world_size_adt: Side length of the stitched world grid in ADTs. Defaults to `WORLD_SIZE_ADT`.

    Returns:
        Tuple `(world_x_yards, world_y_yards)` with origin at the North-West corner and `y` pointing South.

    Raises:
        ValueError: If `world_size_adt` is not positive.
    """
    if world_size_adt <= 0:
        raise ValueError(f"world_size_adt must be positive, got {world_size_adt}")
    u = (lng + 180.0) / 360.0
    clamped_lat = max(-MAX_WEB_MERCATOR_LAT, min(MAX_WEB_MERCATOR_LAT, lat))
    rad = math.radians(clamped_lat)
    v = (1.0 - math.log(math.tan(rad) + 1.0 / math.cos(rad)) / math.pi) / 2.0
    extent = float(world_size_adt) * ADT_SIZE_YARDS
    world_x = u * extent
    world_y = v * extent
    return (world_x, world_y)


def wow_to_world_yards(
    map_id: int,
    wow_x: float,
    wow_y: float,
    *,
    layout: Iterable[Placement] = LAYOUT,
    world_size_adt: int = WORLD_SIZE_ADT,
) -> tuple[float, float]:
    """Convert WoW continent coordinates `(map_id, wow_x, wow_y)` into stitched engine world yards.

    Args:
        map_id: Numeric WoW continent map ID.
        wow_x: WoW North/South coordinate in yards (`+X` North).
        wow_y: WoW West/East coordinate in yards (`+Y` West).
        layout: World placement table. Defaults to `LAYOUT`.
        world_size_adt: Side length of the stitched world grid in ADTs. Defaults to `WORLD_SIZE_ADT`.

    Returns:
        Tuple `(world_x_yards, world_y_yards)` matching the engine world plane.

    Raises:
        LayoutError: If `map_id` is not present in `layout`.
        ValueError: If `world_size_adt` is not positive.
    """
    world_u, world_v = wow_to_world_uv(map_id, wow_x, wow_y, layout=layout, world_size_adt=world_size_adt)
    extent = float(world_size_adt) * ADT_SIZE_YARDS
    return (world_u * extent, world_v * extent)


def wow_to_lng_lat(
    map_id: int,
    wow_x: float,
    wow_y: float,
    *,
    layout: Iterable[Placement] = LAYOUT,
    world_size_adt: int = WORLD_SIZE_ADT,
) -> tuple[float, float] | None:
    """Convert WoW continent coordinates `(map_id, wow_x, wow_y)` into PostGIS `(lng, lat)` degrees.

    Returns `None` when `map_id` is not placed in `layout` (for example battlegrounds or dungeons).

    Args:
        map_id: Numeric WoW continent map ID.
        wow_x: WoW North/South coordinate in yards (`+X` North).
        wow_y: WoW West/East coordinate in yards (`+Y` West).
        layout: World placement table. Defaults to `LAYOUT`.
        world_size_adt: Side length of the stitched world grid in ADTs. Defaults to `WORLD_SIZE_ADT`.

    Returns:
        Tuple `(lng, lat)` in degrees, or `None` if `map_id` is not in `layout`.
    """
    try:
        world_u, world_v = wow_to_world_uv(map_id, wow_x, wow_y, layout=layout, world_size_adt=world_size_adt)
    except LayoutError:
        return None
    return world_uv_to_lng_lat(world_u, world_v)
