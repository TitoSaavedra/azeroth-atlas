"""Mapbox Terrain-RGB DEM baking (`z0..z7`) on the shared 128 x 128 world grid.

Each non-excluded root `.adt` provides a 1024 x 1024 `float32` terrain height grid in yards via `parse_root_heights`,
clamped to sea level (`>= 0.0` yards) and downsampled in height-space to one 512 x 512 lossless RGB PNG tile at zoom 7
(`TILES_DIR/dem/7/{wx}/{wy}.png`).
Lower zooms (`z6..z0`) merge 2 x 2 child quadrants by decoding to `float32` yards first, averaging in height-space,
and re-encoding to Terrain-RGB so 24-bit fixed-point carries across `R/G/B` boundaries are never corrupted. Missing
child quadrants (open ocean) default to `0.0` yards sea level.

Worker functions (`encode_dem_adt`, `compose_dem_parent`) are module-level so they can be pickled by
`ProcessPoolExecutor`, and write through `.part` temporary files before `os.replace`.
"""

from __future__ import annotations

import os
from collections.abc import Iterable, Iterator
from concurrent.futures import Executor
from pathlib import Path

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from wowread.errors import FormatError

from .hd_bake import HD_ADT_SIZE, parse_root_heights, parse_root_holes
from .pool import run_bounded
from .tiles import children_of, parents_of

DEM_MIN_ZOOM = 0
DEM_MAX_ZOOM = 7  # 128 x 128 tiles at z7: 1 tile per ADT cell on the 128 x 128 world grid
DEM_TILE_SIZE = 512
TERRAIN_RGB_OFFSET = -10000.0
TERRAIN_RGB_SCALE = 0.1

_TERRAIN_RGB_MAX_INT = 0xFFFFFF
_DEFAULT_PYRAMID_WINDOW = 16


def dem_tile_file(tiles_dir: Path, zoom: int, x: int, y: int) -> Path:
    """Return the file path of one Terrain-RGB DEM tile.

    Args:
        tiles_dir: Root of the tile volume (`TILES_DIR`).
        zoom: Zoom level of the tile (`DEM_MIN_ZOOM..DEM_MAX_ZOOM`).
        x: Tile column on the world grid at `zoom`.
        y: Tile row on the world grid at `zoom`.

    Returns:
        Path `tiles_dir/dem/<zoom>/<x>/<y>.png`.
    """
    return tiles_dir / "dem" / str(zoom) / str(x) / f"{y}.png"


def encode_terrain_rgb(heights: NDArray[np.float32]) -> NDArray[np.uint8]:
    """Encode terrain heights in yards as 24-bit Mapbox Terrain-RGB channels.

    Applies `v = round((height - (-10000.0)) / 0.1)`, clamps `v` to `[0, 16777215]`, and splits `v` into `(R, G, B)`
    uint8 channels (`0.0` yards encodes as `(1, 134, 160)`). Non-finite values are treated as `0.0` yards.

    Args:
        heights: `float32` array of terrain heights in yards (typically shape `(H, W)`).

    Returns:
        `uint8` RGB array with shape `(*heights.shape, 3)`.
    """
    clean = np.nan_to_num(heights.astype(np.float64), nan=0.0, posinf=1667721.5, neginf=TERRAIN_RGB_OFFSET)
    encoded = np.rint((clean - TERRAIN_RGB_OFFSET) / TERRAIN_RGB_SCALE)
    clamped = np.clip(encoded, 0.0, float(_TERRAIN_RGB_MAX_INT)).astype(np.uint32)
    r = ((clamped >> 16) & 0xFF).astype(np.uint8)
    g = ((clamped >> 8) & 0xFF).astype(np.uint8)
    b = (clamped & 0xFF).astype(np.uint8)
    return np.stack((r, g, b), axis=-1)


def decode_terrain_rgb(rgb: NDArray[np.uint8]) -> NDArray[np.float32]:
    """Decode Mapbox Terrain-RGB channels back into `float32` heights in yards.

    Computes `-10000.0 + (R * 65536 + G * 256 + B) * 0.1` in `float64` before casting to `float32`.

    Args:
        rgb: `uint8` array with trailing RGB channel dimension of size 3 (`(..., 3)`).

    Returns:
        `float32` array of decoded heights in yards with shape `rgb.shape[:-1]`.

    Raises:
        ValueError: If `rgb` does not have a trailing channel dimension of size 3.
    """
    if rgb.ndim < 1 or rgb.shape[-1] != 3:
        raise ValueError(f"Expected RGB array with trailing dimension 3, got shape {rgb.shape}")
    rgb_u32 = rgb.astype(np.uint32)
    encoded = (rgb_u32[..., 0] << 16) | (rgb_u32[..., 1] << 8) | rgb_u32[..., 2]
    heights = TERRAIN_RGB_OFFSET + encoded.astype(np.float64) * TERRAIN_RGB_SCALE
    return heights.astype(np.float32)


def _downsample_2x2(heights: NDArray[np.float32]) -> NDArray[np.float32]:
    """Downsample a 1024 x 1024 `float32` height grid to 512 x 512 by 2 x 2 box averaging.

    Args:
        heights: `1024 x 1024` `float32` height array in yards.

    Returns:
        `512 x 512` `float32` averaged height array in yards.

    Raises:
        ValueError: If `heights` does not have shape `(1024, 1024)`.
    """
    expected = (DEM_TILE_SIZE * 2, DEM_TILE_SIZE * 2)
    if heights.shape != expected:
        raise ValueError(f"Expected height grid of shape {expected}, got {heights.shape}")
    return heights.reshape(DEM_TILE_SIZE, 2, DEM_TILE_SIZE, 2).mean(axis=(1, 3), dtype=np.float32)


def _save_png(rgb: NDArray[np.uint8], destination: Path) -> None:
    """Write an RGB uint8 array as a lossless PNG atomically via a `.part` temporary file.

    Args:
        rgb: `uint8` RGB image array of shape `(H, W, 3)`.
        destination: Final `.png` path; parent directories are created when missing.

    Raises:
        OSError: If the temporary file cannot be written or moved into place.
    """
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(destination.name + ".part")
    Image.fromarray(rgb, mode="RGB").save(temporary, format="PNG")
    os.replace(temporary, destination)


def encode_dem_adt(root_bytes: bytes, destination: str, min_terrain_z: float | None = None) -> None:
    """Bake one zoom-7 512 x 512 Terrain-RGB PNG tile from raw root `.adt` bytes.

    Runs in a worker process. Extracts the 1024 x 1024 `float32` height grid with `parse_root_heights`, optionally
    subtracts `min_terrain_z` so elevated island baselines meet sea level, clamps sub-sea-level depths (`< 0.0` yards)
    to `0.0` so baked ocean tiles stay flush with missing `204` ocean tiles, drops `MCNK.holes` terrain-cutout pixels
    to `0.0` via `parse_root_holes`, downsamples to 512 x 512 via 2 x 2 box averaging in height-space (never RGB
    blending), encodes with `encode_terrain_rgb`, and writes atomically as a lossless PNG.

    Args:
        root_bytes: Raw bytes of the root `.adt` file.
        destination: Destination `.png` file path.
        min_terrain_z: Optional sea-level baseline altitude in yards subtracted from heights before clamping to `0.0`.

    Raises:
        wowread.errors.FormatError: If `root_bytes` is malformed or lacks 256 `MCNK` chunks.
        OSError: If `destination` cannot be written.
    """
    heights_1024 = parse_root_heights(root_bytes)
    if heights_1024.shape != (HD_ADT_SIZE, HD_ADT_SIZE):
        raise FormatError(f"Unexpected root height grid shape {heights_1024.shape}")
    if min_terrain_z is not None:
        heights_1024 = heights_1024 - np.float32(min_terrain_z)
    heights_1024 = np.maximum(heights_1024, np.float32(0.0))
    holes_1024 = parse_root_holes(root_bytes)
    if holes_1024.any():
        heights_1024 = np.where(holes_1024, np.float32(0.0), heights_1024)
    heights_512 = _downsample_2x2(heights_1024)
    rgb = encode_terrain_rgb(heights_512)
    _save_png(rgb, Path(destination))


def compose_dem_parent(children: list[tuple[int, int, str]], destination: str) -> None:
    """Merge up to four child DEM PNG tiles into one parent Terrain-RGB PNG tile.

    Runs in a worker process. Initializes a 1024 x 1024 `float32` canvas at `0.0` yards (sea level), decodes each
    present child PNG via `decode_terrain_rgb` into its 512 x 512 quadrant, downsamples by 2 x 2 box averaging in
    `float32` height-space (carry-safe across RGB boundaries), re-encodes with `encode_terrain_rgb`, and saves
    atomically as a lossless PNG.

    Args:
        children: Tuples `(quadrant_x, quadrant_y, path)` with quadrants in `{0, 1}`.
        destination: Path of the parent `.png` file to write.

    Raises:
        ValueError: If a quadrant index is out of `{0, 1}` or a child PNG is not 512 x 512.
        OSError: If a child PNG cannot be opened or `destination` cannot be written.
    """
    canvas = np.zeros((DEM_TILE_SIZE * 2, DEM_TILE_SIZE * 2), dtype=np.float32)
    for quadrant_x, quadrant_y, path in children:
        if quadrant_x not in (0, 1) or quadrant_y not in (0, 1):
            raise ValueError(f"Invalid DEM child quadrant ({quadrant_x}, {quadrant_y})")
        with Image.open(path) as child_img:
            rgb = np.asarray(child_img.convert("RGB"), dtype=np.uint8)
        if rgb.shape != (DEM_TILE_SIZE, DEM_TILE_SIZE, 3):
            raise ValueError(f"DEM child tile {path} has shape {rgb.shape}, expected {(DEM_TILE_SIZE, DEM_TILE_SIZE, 3)}")
        y0 = quadrant_y * DEM_TILE_SIZE
        x0 = quadrant_x * DEM_TILE_SIZE
        canvas[y0 : y0 + DEM_TILE_SIZE, x0 : x0 + DEM_TILE_SIZE] = decode_terrain_rgb(rgb)

    downsampled = _downsample_2x2(canvas)
    _save_png(encode_terrain_rgb(downsampled), Path(destination))


def build_dem_pyramid(
    tiles_dir: Path,
    touched_z7: Iterable[tuple[int, int]],
    pool: Executor,
    *,
    window: int = _DEFAULT_PYRAMID_WINDOW,
) -> dict[int, int]:
    """Rebuild touched DEM pyramid ancestors from `z6` down to `z0` using height-space merging.

    Children are read from disk at each level, so existing sibling map `z7` tiles are merged cleanly when only one map
    was re-imported.

    Args:
        tiles_dir: Root of the tile volume (`TILES_DIR`).
        touched_z7: Zoom-7 world tile coordinates `(world_x, world_y)` written by this run.
        pool: Executor running `compose_dem_parent` jobs.
        window: Maximum number of parent jobs in flight at once.

    Returns:
        Mapping from zoom level (`6..0`) to the number of parent PNG tiles written at that level.

    Raises:
        ValueError: If `window < 1` or a child tile has invalid dimensions.
        OSError: If reading a child tile or writing a parent tile fails.
    """
    written_per_zoom: dict[int, int] = {}
    current = set(touched_z7)

    for zoom in range(DEM_MAX_ZOOM - 1, DEM_MIN_ZOOM - 1, -1):
        child_zoom = zoom + 1
        parents = parents_of(current)
        if not parents:
            written_per_zoom[zoom] = 0
            current = set()
            continue

        def jobs(
            parents: list[tuple[int, int]] = parents,
            child_zoom: int = child_zoom,
            zoom: int = zoom,
        ) -> Iterator[tuple[tuple[int, int], tuple[list[tuple[int, int, str]], str]]]:
            """Yield `compose_dem_parent` job payloads for one zoom level.

            Args:
                parents: Sorted parent `(x, y)` coordinates at `zoom`.
                child_zoom: Zoom level of the child tiles (`zoom + 1`).
                zoom: Target parent zoom level.

            Yields:
                `((parent_x, parent_y), (children, destination))` for every parent with at least one child on disk.
            """
            for parent_x, parent_y in parents:
                children = [
                    (dx, dy, str(path))
                    for dx, dy, child_x, child_y in children_of(parent_x, parent_y)
                    if (path := dem_tile_file(tiles_dir, child_zoom, child_x, child_y)).is_file()
                ]
                if not children:
                    continue
                destination = str(dem_tile_file(tiles_dir, zoom, parent_x, parent_y))
                yield (parent_x, parent_y), (children, destination)

        written: set[tuple[int, int]] = set()
        for (parent_x, parent_y), future in run_bounded(pool, compose_dem_parent, jobs(), window=window):
            future.result()
            written.add((parent_x, parent_y))
        written_per_zoom[zoom] = len(written)
        current = written

    return written_per_zoom
