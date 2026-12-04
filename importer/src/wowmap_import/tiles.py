"""Tile math and the image work for the world pyramid.

The pyramid is one set of tiles for every map, on the world grid (see world.py). Zoom 8 has 2 x 2 tiles per world
cell (one 1024 x 1024 px Full HD ADT split into four 512 x 512 px quadrants); each lower zoom merges 2 x 2 tiles,
down to zoom 0 for the whole world.

The functions that run in worker processes (`encode_hd_adt`, `encode_minimap`, `compose_parent`) are module-level so
they can be pickled. They only use files and bytes passed in, and they write each tile through a temporary file, so a
failed run never leaves a half-written tile behind.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

from wowread.blp import decode_blp
from wowread.errors import FormatError

from .hd_bake import HD_ADT_SIZE, bake_hd_adt, parse_root_heights
from .liquid import apply_water_transparency

TILE_SIZE = 512
MIN_ZOOM = 0
MAX_ZOOM = 8  # 2 x 2 tiles (512 px) per ADT at this zoom: 256 x 256 tiles across the world
WEBP_QUALITY = 85

_RESAMPLE = Image.Resampling.LANCZOS
_logger = logging.getLogger(__name__)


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


def encode_minimap(
    blp_bytes: bytes,
    destination: str,
    liquid_cells: Sequence[int] | None = None,
    liquid_depths: Sequence[int] | None = None,
) -> None:
    """Decode one minimap BLP, make its water transparent, and write it as a WebP tile.

    Runs in a worker process. The image is brought to `TILE_SIZE` first. Water is made transparent only when the ADT has
    liquid data, so the animated sea under the tiles shows through. The file is written through a temporary name.

    Args:
        blp_bytes: The raw BLP file of the minimap texture.
        destination: Path of the WebP file to write.
        liquid_cells: The 128 x 128 liquid cells of the ADT, or None when it has no liquid data (the tile stays opaque).
        liquid_depths: Optional 128 x 128 liquid depths (`0..255`) for shallow-water and reef transparency.

    Raises:
        wowread.errors.FormatError: If the BLP bytes are malformed.
        OSError: If the destination cannot be written."""
    image = decode_blp(blp_bytes)
    if image.size != (TILE_SIZE, TILE_SIZE):
        image = image.resize((TILE_SIZE, TILE_SIZE), _RESAMPLE)
    rgba = image.convert("RGB").convert("RGBA")
    if liquid_cells is not None:
        rgba = apply_water_transparency(rgba, liquid_cells, liquid_depths)
    _save_webp(rgba, Path(destination))


def encode_hd_adt(
    tex0_bytes: bytes | None,
    root_bytes: bytes | None,
    textures_rgb: dict[int, bytes],
    fallback_minimap_blp: bytes | None,
    destinations_2x2: Mapping[tuple[int, int], str],
    liquid_cells: Sequence[int] | None = None,
    liquid_depths: Sequence[int] | None = None,
    min_terrain_z: float | None = None,
) -> None:
    """Bake one 1024 x 1024 Full HD ADT (or resize the minimap fallback), apply water alpha, and write 4 z8 WebP tiles.

    Runs in a worker process. Attempts `bake_hd_adt` when both `tex0_bytes` and `root_bytes` are available; if baking
    fails or `_tex0.adt` is missing, falls back to decoding `fallback_minimap_blp` and upscaling to 1024 x 1024 with
    Lanczos. Each of the four 512 x 512 quadrants `(dx, dy)` for `dx, dy in (0, 1)` is written atomically.

    Args:
        tex0_bytes: Raw bytes of `_tex0.adt`, or None when absent.
        root_bytes: Raw bytes of the root `.adt`, or None when absent.
        textures_rgb: Subset of raw diffuse BLP bytes keyed by FileDataID used by this ADT.
        fallback_minimap_blp: Raw BLP bytes of the ADT minimap used as fallback, or None if unavailable.
        destinations_2x2: Mapping from `(dx, dy)` quadrant `(0 or 1)` to destination `.webp` file path.
        liquid_cells: 128 x 128 liquid cells of the ADT, or None when the ADT has no liquid data.
        liquid_depths: Optional 128 x 128 liquid depths (`0..255`) for shallow-water and reef transparency.
        min_terrain_z: Optional minimum terrain altitude in yards; pixels below this in `root_bytes` fade to alpha 0.

    Raises:
        KeyError: If `destinations_2x2` does not contain all four `(dx, dy)` quadrants.
        wowread.errors.FormatError: If HD baking fails/is missing and no valid fallback minimap BLP can be decoded.
        OSError: If any destination tile cannot be written.
    """
    required_quadrants = ((0, 0), (1, 0), (0, 1), (1, 1))
    for quadrant in required_quadrants:
        if quadrant not in destinations_2x2:
            raise KeyError(f"missing destination for quadrant {quadrant}")

    image_1024: Image.Image | None = None
    if tex0_bytes is not None and root_bytes is not None:
        try:
            image_1024 = bake_hd_adt(tex0_bytes, root_bytes, textures_rgb)
        except (FormatError, OSError, ValueError) as exc:
            _logger.warning("hd_bake.fallback_to_minimap error=%s", exc, exc_info=True)

    if image_1024 is None:
        if fallback_minimap_blp is None:
            raise FormatError("HD terrain bake unavailable and no fallback minimap BLP provided")
        image_1024 = decode_blp(fallback_minimap_blp).convert("RGB")
        if image_1024.size != (HD_ADT_SIZE, HD_ADT_SIZE):
            image_1024 = image_1024.resize((HD_ADT_SIZE, HD_ADT_SIZE), _RESAMPLE)

    rgba_1024 = image_1024.convert("RGBA")
    if liquid_cells is not None:
        rgba_1024 = apply_water_transparency(rgba_1024, liquid_cells, liquid_depths)
    rgba_1024 = _clear_void_black(rgba_1024)
    if min_terrain_z is not None and root_bytes is not None:
        try:
            rgba_1024 = _mask_below_terrain_z(rgba_1024, root_bytes, min_terrain_z)
        except FormatError as exc:
            _logger.warning("hd_bake.height_mask_skipped error=%s", exc, exc_info=True)

    for dx, dy in required_quadrants:
        box = (dx * TILE_SIZE, dy * TILE_SIZE, (dx + 1) * TILE_SIZE, (dy + 1) * TILE_SIZE)
        _save_webp(rgba_1024.crop(box), Path(destinations_2x2[(dx, dy)]))


def _mask_below_terrain_z(rgba: Image.Image, root_bytes: bytes | memoryview, min_terrain_z: float) -> Image.Image:
    """Turn terrain pixels whose interpolated root height is below `min_terrain_z` transparent with a soft 1px blur.

    Args:
        rgba: A 1024 x 1024 RGBA tile image.
        root_bytes: Raw bytes of the root `.adt` file.
        min_terrain_z: Minimum terrain altitude in yards.

    Returns:
        An RGBA image with alpha multiplied by the blurred `heights >= min_terrain_z` mask."""
    heights = parse_root_heights(root_bytes)
    below_mask = heights < np.float32(min_terrain_z)
    if not below_mask.any():
        return rgba
    keep_u8 = np.where(below_mask, np.uint8(0), np.uint8(255))
    soft_mask = Image.fromarray(keep_u8, mode="L").filter(ImageFilter.GaussianBlur(radius=1.0))
    arr = np.array(rgba, copy=True)
    scale = np.asarray(soft_mask, dtype=np.float32) / np.float32(255.0)
    arr[..., 3] = np.clip(arr[..., 3].astype(np.float32) * scale, 0.0, 255.0).astype(np.uint8)
    return Image.fromarray(arr, mode="RGBA")


def _clear_void_black(rgba: Image.Image) -> Image.Image:
    """Turn pure-black void pixels (empty chunks or `black_s.blp` sea padding) transparent.

    Args:
        rgba: An RGBA tile image.

    Returns:
        An RGBA image where pixels with `R, G, B <= 4` have alpha set to 0."""
    arr = np.array(rgba, copy=True)
    void_mask = (arr[..., 0] <= 4) & (arr[..., 1] <= 4) & (arr[..., 2] <= 4)
    if void_mask.any():
        arr[void_mask, 3] = 0
        return Image.fromarray(arr, mode="RGBA")
    return rgba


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
