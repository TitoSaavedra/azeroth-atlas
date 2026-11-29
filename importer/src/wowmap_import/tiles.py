"""Tile math and the image work for the world pyramid.

The pyramid is one set of tiles for every map, on the world grid (see world.py). Zoom 7 has one tile per world cell
(one ADT); each lower zoom merges 2 x 2 tiles, down to zoom 0 for the whole world.

The functions that run in worker processes (`encode_minimap`, `compose_parent`) are module-level so they can be
pickled. They only use files and bytes passed in, and they write each tile through a temporary file, so a failed
run never leaves a half-written tile behind.
"""

from __future__ import annotations

import os
from collections.abc import Iterable
from pathlib import Path

from PIL import Image

from wowread.blp import decode_blp

TILE_SIZE = 512
MIN_ZOOM = 0
MAX_ZOOM = 7  # one tile per world cell (one ADT) at this zoom: the 128 x 128 world grid
WEBP_QUALITY = 85

_RESAMPLE = Image.Resampling.LANCZOS


def tiles_per_side(zoom: int) -> int:
    """Number of tiles along one edge at `zoom`: 2**zoom (1 at zoom 0, 64 at zoom 6)."""
    return 1 << zoom


def parent_of(x: int, y: int) -> tuple[int, int]:
    """Tile that contains tile (x, y) one zoom level out."""
    return x >> 1, y >> 1


def children_of(x: int, y: int) -> tuple[tuple[int, int, int, int], ...]:
    """The four tiles one zoom level in, as (quadrant x, quadrant y, child x, child y)."""
    return tuple((dx, dy, x * 2 + dx, y * 2 + dy) for dy in (0, 1) for dx in (0, 1))


def parents_of(tiles: Iterable[tuple[int, int]]) -> list[tuple[int, int]]:
    """The distinct tiles one zoom level out that contain any of `tiles`, sorted."""
    return sorted({parent_of(x, y) for x, y in tiles})


def tile_file(tiles_dir: Path, zoom: int, x: int, y: int) -> Path:
    """`TILES_DIR/world/<z>/<x>/<y>.webp`."""
    return tiles_dir / "world" / str(zoom) / str(x) / f"{y}.webp"


def encode_minimap(blp_bytes: bytes, destination: str) -> None:
    """Decode one minimap BLP, bring it to TILE_SIZE, and write it as WebP (worker process)."""
    image = decode_blp(blp_bytes)
    if image.size != (TILE_SIZE, TILE_SIZE):
        image = image.resize((TILE_SIZE, TILE_SIZE), _RESAMPLE)
    _save_webp(image, Path(destination))


def compose_parent(children: list[tuple[int, int, str]], destination: str) -> None:
    """Merge up to four children (quadrant x, quadrant y, file) into one TILE_SIZE tile (worker process).

    Missing quadrants stay transparent. The 2 x 2 canvas is scaled down with Lanczos, so every level keeps the
    same pixel density as the base tiles.
    """
    canvas = Image.new("RGBA", (TILE_SIZE * 2, TILE_SIZE * 2), (0, 0, 0, 0))
    for quadrant_x, quadrant_y, path in children:
        with Image.open(path) as child:
            canvas.paste(child.convert("RGBA"), (quadrant_x * TILE_SIZE, quadrant_y * TILE_SIZE))
    _save_webp(canvas.resize((TILE_SIZE, TILE_SIZE), _RESAMPLE), Path(destination))


def _save_webp(image: Image.Image, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(destination.name + ".part")
    image.save(temporary, format="WEBP", quality=WEBP_QUALITY)
    os.replace(temporary, destination)
