"""World layout: the offsets of our table, the overlap and grid checks, and the ADT to world cell math.

Pure arithmetic on synthetic placements. The real offsets are checked against the footprints recorded from the client.
"""

from __future__ import annotations

import pytest

from wowmap_import.maps import KNOWN_MAPS
from wowmap_import.world import (
    LAYOUT,
    WORLD_SIZE_ADT,
    Footprint,
    LayoutError,
    Placement,
    placement_of,
    validate_layout,
    world_cell,
)


def _placement(map_id: int, world_x: int, world_y: int, footprint: Footprint) -> Placement:
    """Build a placement from plain numbers, for the layout tests.

    Args:
        map_id: Map id.
        world_x: World column of the ADT (0, 0).
        world_y: World row of the ADT (0, 0).
        footprint: The recorded ADT bounds.

    Returns:
        The placement."""
    return Placement(map_id=map_id, world_x=world_x, world_y=world_y, footprint=footprint)


SQUARE = Footprint(min_x=0, max_x=9, min_y=0, max_y=9)


def test_the_layout_covers_every_known_map_and_nothing_else() -> None:
    assert {placement.map_id for placement in LAYOUT} == set(KNOWN_MAPS) == {0, 1}


def test_the_shipped_layout_is_valid_on_the_128_grid() -> None:
    validate_layout(LAYOUT)
    assert WORLD_SIZE_ADT == 128


def test_kalimdor_sits_west_and_the_eastern_kingdoms_east_with_a_four_adt_sea_gap() -> None:
    kalimdor = placement_of(1).world_rect()
    eastern_kingdoms = placement_of(0).world_rect()

    assert kalimdor.max_x < eastern_kingdoms.min_x
    assert eastern_kingdoms.min_x - kalimdor.max_x - 1 == 4  # columns strictly between the two footprints


def test_both_continents_are_centred_on_the_same_row_of_the_world() -> None:
    centres = []
    for map_id in (0, 1):
        rect = placement_of(map_id).world_rect()
        centres.append((rect.min_y + rect.max_y) / 2)

    assert centres == [63.5, 63.5]  # the middle of 128 rows is between rows 63 and 64


def test_the_recorded_footprints_are_the_client_adt_bounds() -> None:
    assert placement_of(0).footprint == Footprint(min_x=23, max_x=45, min_y=20, max_y=61)
    assert placement_of(1).footprint == Footprint(min_x=0, max_x=48, min_y=0, max_y=55)


def test_a_footprint_must_not_be_empty() -> None:
    with pytest.raises(LayoutError, match="empty footprint"):
        Footprint(min_x=5, max_x=4, min_y=0, max_y=0)


def test_overlapping_placements_are_refused() -> None:
    first = _placement(0, 10, 10, SQUARE)
    second = _placement(1, 19, 15, SQUARE)  # shares column 19 with the first

    with pytest.raises(LayoutError, match="overlap"):
        validate_layout([first, second])


def test_touching_but_not_overlapping_placements_are_accepted() -> None:
    first = _placement(0, 10, 10, SQUARE)
    second = _placement(1, 20, 10, SQUARE)  # starts right after the first one ends

    validate_layout([first, second])


def test_a_placement_outside_the_grid_is_refused_on_either_edge() -> None:
    with pytest.raises(LayoutError, match="does not fit"):
        validate_layout([_placement(0, 120, 0, SQUARE)])  # columns 120..129 on a 128 grid
    with pytest.raises(LayoutError, match="does not fit"):
        validate_layout([_placement(0, -1, 0, SQUARE)])


def test_the_same_map_placed_twice_is_refused() -> None:
    with pytest.raises(LayoutError, match="placed twice"):
        validate_layout([_placement(0, 0, 0, SQUARE), _placement(0, 50, 50, SQUARE)])


def test_an_adt_maps_to_its_world_cell_by_the_offset() -> None:
    placement = _placement(1, world_x=26, world_y=36, footprint=Footprint(0, 48, 0, 55))

    assert world_cell(placement, 0, 0) == (26, 36)
    assert world_cell(placement, 48, 55) == (74, 91)


def test_an_adt_outside_the_recorded_footprint_is_an_error_not_a_clamp() -> None:
    placement = _placement(1, world_x=26, world_y=36, footprint=Footprint(0, 48, 0, 55))

    with pytest.raises(LayoutError, match="outside its recorded footprint"):
        world_cell(placement, 49, 0)


def test_an_unknown_map_has_no_placement() -> None:
    with pytest.raises(LayoutError, match="no entry"):
        placement_of(999)
