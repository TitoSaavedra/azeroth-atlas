"""Liquid for the tiles: which cells of an ADT are water, and how that becomes transparency.

Water cells are made transparent in the minimap tile, so the animated water drawn under the tiles shows through. Only
the liquid type ids listed in `TRANSPARENT_LIQUID_TYPES` become transparent. Magma, slime and any id not listed stay
opaque, so an unknown liquid never shows as sea by mistake.

The ids are the uint16 liquid types of the MH2O chunk on build 1.60.1.71139. They were classified on 2026-11-29 from the
minimap colour under their cells (see `.me/research/mh2o-liquid/findings.md`): the brightest red and orange types are
magma (7, 1267), the bright green ones slime (1268, 1269, 1347, 1348, 1349). The rest are dark on the minimap, which is
how water looks there, so they are water. Ocean is 1250, by far the largest.
"""

from __future__ import annotations

from collections.abc import Sequence

from PIL import Image, ImageChops, ImageFilter

from wowread.adt import CELLS_PER_SIDE, NO_LIQUID

MAGMA_LIQUID_TYPES = frozenset({7, 1267})
SLIME_LIQUID_TYPES = frozenset({1268, 1269, 1347, 1348, 1349})
TRANSPARENT_LIQUID_TYPES = frozenset(
    {1250, 1325, 1240, 1288, 1297, 1319, 1313, 1343, 1337, 1320, 1339, 1340, 5, 1324, 1284, 1306, 1338, 1345}
)
# The edge between water and land is fed by a few pixels of blur, so the coast fades instead of stepping.
FEATHER_RADIUS = 2.0


def is_transparent_liquid(cell: int) -> bool:
    """Tell whether a liquid cell becomes transparent in the tile.

    Args:
        cell: A liquid type id, or `NO_LIQUID` for an empty cell.

    Returns:
        True for the types in `TRANSPARENT_LIQUID_TYPES` (the water and ocean types)."""
    return cell in TRANSPARENT_LIQUID_TYPES


def water_cell_count(cells: Sequence[int]) -> int:
    """Count the cells that become transparent.

    Args:
        cells: The 128 x 128 liquid cells of one ADT.

    Returns:
        The number of cells whose type is transparent water."""
    return sum(1 for cell in cells if is_transparent_liquid(cell))


def liquid_cell_count(cells: Sequence[int]) -> int:
    """Count the cells that hold any liquid.

    Args:
        cells: The 128 x 128 liquid cells of one ADT.

    Returns:
        The number of cells that are not `NO_LIQUID`, transparent or not."""
    return sum(1 for cell in cells if cell != NO_LIQUID)


def apply_water_transparency(image: Image.Image, cells: Sequence[int]) -> Image.Image:
    """Return an RGBA copy of a square tile whose water is transparent.

    Args:
        image: The tile to copy. It must be square.
        cells: The 128 x 128 liquid cells of the ADT the tile shows.

    Returns:
        An RGBA image with the colours of `image` and alpha 0 on transparent water, 255 everywhere else.

    Raises:
        ValueError: If `cells` does not hold 128 x 128 values."""
    size = image.size[0]
    rgba = image.convert("RGBA")
    rgba.putalpha(ImageChops.invert(water_mask(cells, size)))
    return rgba


def water_mask(cells: Sequence[int], size: int) -> Image.Image:
    """Build the soft mask of the transparent water, at tile resolution.

    The 128 x 128 cell grid is upscaled with nearest neighbour (crisp block edges), then blurred by `FEATHER_RADIUS`,
    scaled to `size`, so the edge fades.

    Args:
        cells: The 128 x 128 liquid cells of one ADT.
        size: Side of the output in pixels.

    Returns:
        A mode L image of `size` x `size` pixels: 255 on transparent water, 0 elsewhere, soft at the edges.

    Raises:
        ValueError: If `cells` does not hold 128 x 128 values."""
    if len(cells) != CELLS_PER_SIDE * CELLS_PER_SIDE:
        raise ValueError(f"a liquid map has {CELLS_PER_SIDE * CELLS_PER_SIDE} cells, got {len(cells)}")
    cell_image = Image.new("L", (CELLS_PER_SIDE, CELLS_PER_SIDE), 0)
    cell_image.putdata([255 if is_transparent_liquid(cell) else 0 for cell in cells])
    upscaled = cell_image.resize((size, size), Image.Resampling.NEAREST)
    return upscaled.filter(ImageFilter.GaussianBlur(radius=FEATHER_RADIUS * size / 512))
