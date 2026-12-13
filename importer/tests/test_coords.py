"""Unit tests for WoW world-yard to PostGIS EPSG:4326 coordinate conversions."""

from __future__ import annotations

import numpy as np
import pytest

from wowmap_import.coords import (
    lng_lat_to_world_yards,
    wow_to_adt_coords,
    wow_to_lng_lat,
    wow_to_world_uv,
    wow_to_world_yards,
)
from wowmap_import.world import LayoutError, placement_of
from wowread.wmo import ADT_SIZE_YARDS, ModfEntry, modf_to_world_coords


@pytest.mark.parametrize(
    ("name", "map_id", "wow_x", "wow_y"),
    [
        ("Stormwind", 0, -8832.8, 478.6),
        ("Orgrimmar", 1, 1677.6, -4315.7),
        ("Undercity", 0, 1568.6, 268.0),
        ("Zephras Isle", 2991, 1848.3, 569.1),
    ],
)
def test_wow_to_lng_lat_round_trip(name: str, map_id: int, wow_x: float, wow_y: float) -> None:
    """Converting WoW yards to (lng, lat) and back via Web Mercator reproduces world yards."""
    placement = placement_of(map_id)
    adt_x, adt_y = wow_to_adt_coords(wow_x, wow_y)
    assert placement.footprint.contains(int(adt_x), int(adt_y)), f"{name} outside footprint"

    expected_x, expected_y = wow_to_world_yards(map_id, wow_x, wow_y)
    lng_lat = wow_to_lng_lat(map_id, wow_x, wow_y)
    assert lng_lat is not None
    round_x, round_y = lng_lat_to_world_yards(*lng_lat)

    assert round_x == pytest.approx(expected_x, abs=1e-6)
    assert round_y == pytest.approx(expected_y, abs=1e-6)


def test_wow_to_adt_coords_matches_modf_to_world_coords() -> None:
    """`wow_to_adt_coords` matches `modf_to_world_coords` for a zero-vertex placement."""
    wow_x, wow_y = -8832.8, 478.6
    modf_x = 32.0 * ADT_SIZE_YARDS - wow_y
    modf_z = 32.0 * ADT_SIZE_YARDS - wow_x
    entry = ModfEntry(
        file_data_id=1,
        name_path=None,
        unique_id=1,
        position=(modf_x, 0.0, modf_z),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(0.0, 0.0, 0.0),
        scale=1.0,
        flags=0x0008,
        doodad_set=0,
        name_set=0,
    )
    origin = np.zeros((1, 3), dtype=np.float32)
    modf_adt_x, modf_adt_y, _ = modf_to_world_coords(entry, origin)
    adt_x, adt_y = wow_to_adt_coords(wow_x, wow_y)

    assert float(modf_adt_x[0]) == pytest.approx(adt_x, abs=1e-4)
    assert float(modf_adt_y[0]) == pytest.approx(adt_y, abs=1e-4)


def test_unknown_map_id_and_invalid_grid_size() -> None:
    """Unknown maps return None from `wow_to_lng_lat` and raise `LayoutError` from `wow_to_world_uv`."""
    assert wow_to_lng_lat(30, 574.2, -46.7) is None
    with pytest.raises(LayoutError):
        wow_to_world_uv(30, 574.2, -46.7)
    with pytest.raises(ValueError):
        wow_to_world_uv(0, 0.0, 0.0, world_size_adt=0)
    with pytest.raises(ValueError):
        lng_lat_to_world_yards(0.0, 0.0, world_size_adt=0)
