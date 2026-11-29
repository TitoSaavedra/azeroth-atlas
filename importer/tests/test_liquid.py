"""Liquid cells to tile transparency: which liquid types become transparent, the feathered edge, and the cell counts.
Synthetic cell maps and in-memory images only.
"""

from __future__ import annotations

from array import array

import pytest
from PIL import Image

from wowmap_import.liquid import (
    TRANSPARENT_LIQUID_TYPES,
    apply_water_transparency,
    liquid_cell_count,
    water_cell_count,
    water_mask,
)
from wowread.adt import CELLS_PER_SIDE, NO_LIQUID

CELLS = CELLS_PER_SIDE * CELLS_PER_SIDE


def cells_with(fill: dict[tuple[int, int], int]) -> array:
    """Build a cell map with the given cells set and every other cell empty.

    Args:
        fill: Map of (column, row) to the liquid value to store there.

    Returns:
        The 128 x 128 cell map as bytes."""
    data = array("H", [NO_LIQUID]) * CELLS
    for (x, y), value in fill.items():
        data[y * CELLS_PER_SIDE + x] = value
    return data


def test_water_and_ocean_are_transparent_and_magma_slime_and_unknown_are_not() -> None:
    assert {1250, 1325} <= TRANSPARENT_LIQUID_TYPES
    assert not {7, 1267, 1268} & TRANSPARENT_LIQUID_TYPES
    cells = cells_with({(0, 0): 1250, (1, 0): 1325, (2, 0): 7, (3, 0): 1268, (4, 0): 77})

    assert water_cell_count(cells) == 2
    assert liquid_cell_count(cells) == 5


def test_an_empty_cell_is_never_transparent_water() -> None:
    assert water_cell_count(array("H", [NO_LIQUID]) * CELLS) == 0


def test_the_water_mask_is_solid_inside_a_water_block_and_empty_outside() -> None:
    # Cells 10..19 on both axes are water: pixels 40..79 of a 128 px-per-512 px map (4 px per cell) are in the block.
    cells = cells_with({(x, y): 1250 for x in range(10, 20) for y in range(10, 20)})

    mask = water_mask(cells, 512)

    assert mask.mode == "L"
    assert mask.size == (512, 512)
    assert mask.getpixel((60, 60)) > 240  # deep inside the block
    assert mask.getpixel((5, 5)) == 0  # far from it
    assert mask.getpixel((500, 500)) == 0


def test_the_edge_of_the_water_is_feathered_not_stepped() -> None:
    cells = cells_with({(x, y): 1250 for x in range(10, 20) for y in range(10, 20)})

    mask = water_mask(cells, 512)

    edge = mask.getpixel((40, 60))  # the first pixel column of the block
    assert 20 < edge < 235, edge


def test_magma_does_not_make_the_tile_transparent() -> None:
    cells = cells_with({(x, y): 7 for x in range(0, 128) for y in range(0, 128)})

    assert water_mask(cells, 512).getextrema() == (0, 0)


def test_apply_water_transparency_keeps_land_opaque_and_water_see_through() -> None:
    land = Image.new("RGB", (512, 512), (90, 120, 60))
    cells = cells_with({(x, y): 1250 for x in range(64, 128) for y in range(0, 64)})  # the north-east quarter

    rgba = apply_water_transparency(land, cells)

    assert rgba.mode == "RGBA"
    assert rgba.getpixel((400, 50))[3] < 20  # water: almost transparent
    assert rgba.getpixel((50, 400))[3] == 255  # land: opaque
    assert rgba.getpixel((50, 400))[:3] == (90, 120, 60)  # the colours are the minimap's


def test_a_cell_map_of_the_wrong_length_is_refused() -> None:
    with pytest.raises(ValueError, match="cells"):
        water_mask(array("H", [0] * 10), 512)
