"""Tile math and the image work for the world pyramid.

The pyramid is one set of tiles for every map, on the world grid (see world.py). Zoom 7 has one tile per world cell
(one ADT); each lower zoom merges 2 x 2 tiles, down to zoom 0 for the whole world.

The functions that run in worker processes (`encode_minimap`, `compose_parent`) are module-level so they can be
pickled. They only use files and bytes passed in, and they write each tile through a temporary file, so a failed
run never leaves a half-written tile behind.
"""

from __future__ import annotations

import os
from collections.abc import Iterable, Sequence
from pathlib import Path

from PIL import Image

from wowread.blp import decode_blp

from .liquid import apply_water_transparency

TILE_SIZE = 512
MIN_ZOOM = 0
MAX_ZOOM = 7  # one tile per world cell (one ADT) at this zoom: the 128 x 128 world grid
WEBP_QUALITY = 85

_RESAMPLE = Image.Resampling.LANCZOS


def tiles_per_side(zoom: int) -> int:
    """Return how many tiles run along one edge of the world at a zoom level.

    Args:
        zoom: Zoom level, from `MIN_ZOOM` to `MAX_ZOOM`.

    Returns:
        2 to the power of `zoom`."""
    return 1 << zoom


def parent_of(x: int, y: int) -> tuple[int, int]:
    """Return the tile one zoom level out that contains tile (x, y).

    Args:
        x: Tile column at the child zoom.
        y: Tile row at the child zoom.

    Returns:
        The parent tile as (column, row) at the zoom below."""
    return x >> 1, y >> 1


def children_of(x: int, y: int) -> tuple[tuple[int, int, int, int], ...]:
    """Return the four tiles one zoom level in that make up tile (x, y).

    Args:
        x: Tile column at the parent zoom.
        y: Tile row at the parent zoom.

    Returns:
        Four tuples (quadrant x, quadrant y, child x, child y), with quadrant 0 or 1 on each axis."""
    return tuple((dx, dy, x * 2 + dx, y * 2 + dy) for dy in (0, 1) for dx in (0, 1))


def parents_of(tiles: Iterable[tuple[int, int]]) -> list[tuple[int, int]]:
    """Return the distinct parent tiles of a set of tiles, sorted.

    Args:
        tiles: Tiles as (column, row) at one zoom level.

    Returns:
        The parents one zoom level out, without duplicates, in sorted order."""
    return sorted({parent_of(x, y) for x, y in tiles})


def tile_file(tiles_dir: Path, zoom: int, x: int, y: int) -> Path:
    """Return the file path of one world tile.

    Args:
        tiles_dir: Root of the tile volume (`TILES_DIR`).
        zoom: Zoom level of the tile.
        x: Tile column.
        y: Tile row.

    Returns:
        `tiles_dir/world/<zoom>/<x>/<y>.webp`."""
    return tiles_dir / "world" / str(zoom) / str(x) / f"{y}.webp"


def encode_minimap(blp_bytes: bytes, destination: str, liquid_cells: Sequence[int] | None = None) -> None:
    """Decode one minimap BLP, make its water transparent, and write it as a WebP tile.

    Runs in a worker process. The image is brought to `TILE_SIZE` first. Water is made transparent only when the ADT has
    liquid data, so the animated sea under the tiles shows through. The file is written through a temporary name.

    Args:
        blp_bytes: The raw BLP file of the minimap texture.
        destination: Path of the WebP file to write.
        liquid_cells: The 128 x 128 liquid cells of the ADT, or None when it has no liquid data (the tile stays opaque).

    Raises:
        wowread.errors.FormatError: If the BLP bytes are malformed.
        OSError: If the destination cannot be written."""
    image = decode_blp(blp_bytes)
    if image.size != (TILE_SIZE, TILE_SIZE):
        image = image.resize((TILE_SIZE, TILE_SIZE), _RESAMPLE)
    rgba = image.convert("RGB").convert("RGBA")
    if liquid_cells is not None:
        rgba = apply_water_transparency(rgba, liquid_cells)
    _save_webp(rgba, Path(destination))


def compose_parent(children: list[tuple[int, int, str]], destination: str) -> None:
    """Merge up to four child tiles into one tile of the zoom above.

    Runs in a worker process. Missing quadrants stay transparent. The 2 x 2 canvas is scaled down with Lanczos, so every
    level keeps the same pixel density as the base tiles. The file is written through a temporary name.

    Args:
        children: Tuples (quadrant x, quadrant y, path of the child WebP), with quadrant 0 or 1 on each axis.
        destination: Path of the parent WebP to write.

    Raises:
        OSError: If a child cannot be read or the destination cannot be written."""
    canvas = Image.new("RGBA", (TILE_SIZE * 2, TILE_SIZE * 2), (0, 0, 0, 0))
    for quadrant_x, quadrant_y, path in children:
        with Image.open(path) as child:
            canvas.paste(child.convert("RGBA"), (quadrant_x * TILE_SIZE, quadrant_y * TILE_SIZE))
    _save_webp(canvas.resize((TILE_SIZE, TILE_SIZE), _RESAMPLE), Path(destination))


def _save_webp(image: Image.Image, destination: Path) -> None:
    """Save an image as WebP through a temporary file, so a failed run never leaves a half-written tile.

    Args:
        image: The image to save. RGBA keeps the transparency.
        destination: Final path of the tile. Its parent folders are created when missing.

    Raises:
        OSError: If the file cannot be written or moved into place."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(destination.name + ".part")
    image.save(temporary, format="WEBP", quality=WEBP_QUALITY)
    os.replace(temporary, destination)
