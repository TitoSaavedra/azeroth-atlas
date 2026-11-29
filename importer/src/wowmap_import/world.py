"""World layout: every continent's ADTs on one shared plane of 128 x 128 ADTs.

The client gives each continent its own 64 x 64 ADT grid, so the continents would all sit on top of each other. The
layout table below is ours, not the client's: it places each map's ADT (x, y) on world cell (x + world_x, y + world_y),
with Kalimdor to the west, the Eastern Kingdoms to the east and a sea gap between them, roughly as on the in-game
world map. `validate_layout` refuses any table whose footprints overlap or leave the grid, so the import fails loudly
instead of drawing one continent over another.

The footprints are the ADT bounds of each map as read from its WDT in client build 1.60.1.71139 (2026-11-29). If a new
build adds ADTs outside them, the import stops with a LayoutError and the footprint is updated here.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

WORLD_SIZE_ADT = 128


class LayoutError(Exception):
    """Raised when the layout table or a map's ADTs do not fit the world grid, or overlap another map.

    Raised by `validate_layout`, `placement_of` and `world_cell`. The message names the map and the offending bounds."""


@dataclass(frozen=True, slots=True)
class Footprint:
    """Inclusive ADT bounds of one map, in the map's own numbering (the numbers in its ADT file names).

    Attributes:
        min_x: Smallest ADT column.
        max_x: Largest ADT column (inclusive).
        min_y: Smallest ADT row.
        max_y: Largest ADT row (inclusive)."""

    min_x: int
    max_x: int
    min_y: int
    max_y: int

    def __post_init__(self) -> None:
        """Reject an empty footprint.

        Raises:
            LayoutError: If `min_x > max_x` or `min_y > max_y`."""
        if self.min_x > self.max_x or self.min_y > self.max_y:
            raise LayoutError(f"empty footprint: {self}")

    def contains(self, x: int, y: int) -> bool:
        """Tell whether ADT (x, y) lies inside the footprint.

        Args:
            x: ADT column in the map's own numbering.
            y: ADT row in the map's own numbering.

        Returns:
            True when both bounds include the ADT; both ends are inclusive."""
        return self.min_x <= x <= self.max_x and self.min_y <= y <= self.max_y


@dataclass(frozen=True, slots=True)
class WorldRect:
    """Inclusive rectangle of world cells, one cell per ADT.

    Attributes:
        min_x: Westmost column.
        max_x: Eastmost column (inclusive).
        min_y: Northmost row.
        max_y: Southmost row (inclusive)."""

    min_x: int
    max_x: int
    min_y: int
    max_y: int

    def overlaps(self, other: WorldRect) -> bool:
        """Tell whether two rectangles share at least one cell.

        Args:
            other: The rectangle to compare with.

        Returns:
            True when the two rectangles share at least one cell. Rectangles one cell apart (a sea gap of zero) do not overlap."""
        return (
            self.min_x <= other.max_x
            and other.min_x <= self.max_x
            and self.min_y <= other.max_y
            and other.min_y <= self.max_y
        )


@dataclass(frozen=True, slots=True)
class Placement:
    """Where one map sits on the world grid.

    Attributes:
        map_id: Map id the placement belongs to.
        world_x: World column of the map's ADT (0, 0). An offset, so any integer.
        world_y: World row of the map's ADT (0, 0).
        footprint: The map's recorded ADT bounds in its own numbering."""

    map_id: int
    world_x: int
    world_y: int
    footprint: Footprint

    def world_rect(self) -> WorldRect:
        """Return the rectangle of world cells the footprint covers.

        Returns:
            The footprint moved by the placement offset, inclusive on both ends."""
        return WorldRect(
            min_x=self.footprint.min_x + self.world_x,
            max_x=self.footprint.max_x + self.world_x,
            min_y=self.footprint.min_y + self.world_y,
            max_y=self.footprint.max_y + self.world_y,
        )


# Layout of the continents on the world grid. Chosen on 2026-11-29 from the footprints above:
# - Kalimdor (49 x 56 ADTs) at x 26..74, y 36..91: west, vertically centred (centre row 63.5 of 128);
# - Eastern Kingdoms (23 x 42 ADTs) at x 79..101, y 43..84: east, vertically centred (centre row 63.5 of 128);
# - a sea gap of 4 ADTs between them (columns 75 to 78), and 26 empty ADTs on each side of the pair.
LAYOUT: tuple[Placement, ...] = (
    Placement(map_id=0, world_x=56, world_y=23, footprint=Footprint(min_x=23, max_x=45, min_y=20, max_y=61)),
    Placement(map_id=1, world_x=26, world_y=36, footprint=Footprint(min_x=0, max_x=48, min_y=0, max_y=55)),
)


def validate_layout(placements: Iterable[Placement], grid: int = WORLD_SIZE_ADT) -> None:
    """Check that every placement lies on the grid and that no two placements overlap.

    Overlap is checked on the rectangles that hold each footprint, which is conservative: two maps whose rectangles are
    disjoint can never draw on the same cell.

    Args:
        placements: The placements to check (the whole layout, or any subset).
        grid: Side of the world grid in ADTs.

    Raises:
        LayoutError: If a map is placed twice, leaves the grid, or overlaps another map."""
    placed = list(placements)
    seen: set[int] = set()
    for placement in placed:
        if placement.map_id in seen:
            raise LayoutError(f"map {placement.map_id} is placed twice")
        seen.add(placement.map_id)
        rect = placement.world_rect()
        if rect.min_x < 0 or rect.min_y < 0 or rect.max_x >= grid or rect.max_y >= grid:
            raise LayoutError(f"map {placement.map_id} does not fit the {grid} x {grid} world grid: {rect}")
    for index, first in enumerate(placed):
        for second in placed[index + 1 :]:
            if first.world_rect().overlaps(second.world_rect()):
                raise LayoutError(
                    f"maps {first.map_id} and {second.map_id} overlap on the world grid: "
                    f"{first.world_rect()} and {second.world_rect()}"
                )


def placement_of(map_id: int, layout: Iterable[Placement] = LAYOUT) -> Placement:
    """Return the placement of one map from the layout table.

    Args:
        map_id: Map id to look up.
        layout: The layout to search. Defaults to the shipped `LAYOUT`.

    Returns:
        The placement of `map_id`.

    Raises:
        LayoutError: If the layout has no entry for `map_id`."""
    for placement in layout:
        if placement.map_id == map_id:
            return placement
    raise LayoutError(f"map {map_id} has no entry in the world layout")


def world_cell(placement: Placement, x: int, y: int) -> tuple[int, int]:
    """Return the world cell of one ADT of a placed map.

    An ADT outside the recorded footprint is an error and is never clamped, because clamping would draw it over another map.

    Args:
        placement: Placement of the map the ADT belongs to.
        x: ADT column in the map's own numbering.
        y: ADT row in the map's own numbering.

    Returns:
        The world cell as (column, row).

    Raises:
        LayoutError: If (x, y) is outside the placement's footprint."""
    if not placement.footprint.contains(x, y):
        raise LayoutError(
            f"ADT {x},{y} of map {placement.map_id} is outside its recorded footprint {placement.footprint}; "
            "update the footprint in wowmap_import/world.py"
        )
    return x + placement.world_x, y + placement.world_y
