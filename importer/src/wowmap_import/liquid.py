"""Liquid for the tiles: 7-category classification, transparency masks, downhill flow, and the RGB world liquid map.

Every verified liquid type from `LiquidType.db2` (ocean, lake, river, swamp, magma, slime, and tar) becomes transparent
in the minimap tile so the WebGL water shader can animate it according to its category and flow vector in
`world/liquids.png`. Any unknown liquid type id and `NO_LIQUID` stay opaque so unverified ids never show as liquid by
mistake.

`world/liquids.png` is an RGB image at chunk resolution (16 x 16 px per ADT):
- R channel: liquid category (`0` ocean, `42` lake, `85` river, `128` swamp, `170` magma, `212` slime, `255` tar).
- G, B channels: unit downhill flow vector encoded as `round((v * 0.5 + 0.5) * 255)` for rivers, or `(128, 128)` for
  non-rivers / still water.
"""

from __future__ import annotations

import math
import os
from collections import Counter
from collections.abc import Mapping, Sequence
from pathlib import Path

from PIL import Image, ImageChops, ImageFilter

from wowread.adt import CELLS_PER_SIDE, CHUNKS_PER_SIDE, NO_LIQUID, TILES_PER_CHUNK_SIDE, ChunkLiquid

from .world import Placement, world_cell

OCEAN_LIQUID_TYPE = 1250

LIQUID_CODE_OCEAN = 0
LIQUID_CODE_LAKE = 42
LIQUID_CODE_RIVER = 85
LIQUID_CODE_SWAMP = 128
LIQUID_CODE_MAGMA = 170
LIQUID_CODE_SLIME = 212
LIQUID_CODE_TAR = 255
LIQUID_MAP_CELL_PX = 16

FLOW_NEUTRAL_BYTE = 128
FLOW_SLOPE_THRESHOLD = 0.03
FLOW_LOCAL_GRAD_EPS = 1e-4
FLOW_SMOOTH_PASSES = 8

OCEAN_LIQUID_TYPES = frozenset({1250, 1251})
LAKE_LIQUID_TYPES = frozenset({5, 1240, 1279, 1306, 1319, 1320, 1324, 1325, 1337, 1343})
RIVER_LIQUID_TYPES = frozenset({1288})
SWAMP_LIQUID_TYPES = frozenset({1297, 1313, 1338, 1339, 1340})
MAGMA_LIQUID_TYPES = frozenset({7, 1267})
SLIME_LIQUID_TYPES = frozenset({1268, 1269, 1345, 1347, 1348, 1349})
TAR_LIQUID_TYPES = frozenset({1284})

WATER_LIQUID_TYPES = OCEAN_LIQUID_TYPES | LAKE_LIQUID_TYPES | RIVER_LIQUID_TYPES
TRANSPARENT_LIQUID_TYPES = (
    WATER_LIQUID_TYPES | SWAMP_LIQUID_TYPES | MAGMA_LIQUID_TYPES | SLIME_LIQUID_TYPES | TAR_LIQUID_TYPES
)

_LIQUID_CODE_BY_TYPE: dict[int, int] = {
    **dict.fromkeys(OCEAN_LIQUID_TYPES, LIQUID_CODE_OCEAN),
    **dict.fromkeys(LAKE_LIQUID_TYPES, LIQUID_CODE_LAKE),
    **dict.fromkeys(RIVER_LIQUID_TYPES, LIQUID_CODE_RIVER),
    **dict.fromkeys(SWAMP_LIQUID_TYPES, LIQUID_CODE_SWAMP),
    **dict.fromkeys(MAGMA_LIQUID_TYPES, LIQUID_CODE_MAGMA),
    **dict.fromkeys(SLIME_LIQUID_TYPES, LIQUID_CODE_SLIME),
    **dict.fromkeys(TAR_LIQUID_TYPES, LIQUID_CODE_TAR),
}
_SPECIAL_LIQUID_CODES = frozenset(
    {
        LIQUID_CODE_LAKE,
        LIQUID_CODE_RIVER,
        LIQUID_CODE_SWAMP,
        LIQUID_CODE_MAGMA,
        LIQUID_CODE_SLIME,
        LIQUID_CODE_TAR,
    }
)
_WATER_CATEGORY_CODES = frozenset({LIQUID_CODE_OCEAN, LIQUID_CODE_LAKE, LIQUID_CODE_RIVER})
_FRESHWATER_CATEGORY_CODES = frozenset({LIQUID_CODE_LAKE, LIQUID_CODE_RIVER})
_NEIGHBOR_OFFSETS_R2: tuple[tuple[int, int, float], ...] = tuple(
    (ox, oy, float(ox * ox + oy * oy))
    for oy in range(-2, 3)
    for ox in range(-2, 3)
    if (ox, oy) != (0, 0)
)
_NEIGHBOR_OFFSETS_R1: tuple[tuple[int, int, float], ...] = tuple(
    (ox, oy, 1.0 / math.hypot(ox, oy))
    for oy in (-1, 0, 1)
    for ox in (-1, 0, 1)
    if (ox, oy) != (0, 0)
)

# The edge between water and land is fed by a few pixels of blur, so the coast fades instead of stepping.
FEATHER_RADIUS = 2.0
# At depth == 0 (shallowest shoreline/reef), the water mask starts at ~47% (120/255), leaving ~53% of the seabed
# visible beneath animated water; by DEEP_WATER_DEPTH (140), the mask reaches 255 (100% animated water).
SHALLOW_WATER_MIN_MASK = 120
DEEP_WATER_DEPTH = 140
_OPAQUE_MASK_LIQUID_TYPES = MAGMA_LIQUID_TYPES | SLIME_LIQUID_TYPES | TAR_LIQUID_TYPES
_DEPTH_INTERPOLATED_LIQUID_TYPES = WATER_LIQUID_TYPES | SWAMP_LIQUID_TYPES

_BORDER_WIDTH = TILES_PER_CHUNK_SIDE
_INTERIOR_END = CELLS_PER_SIDE - _BORDER_WIDTH
_BORDER_STRIPS: tuple[tuple[int, ...], ...] = (
    tuple(row * CELLS_PER_SIDE + col for row in range(0, _BORDER_WIDTH) for col in range(CELLS_PER_SIDE)),
    tuple(
        row * CELLS_PER_SIDE + col
        for row in range(_INTERIOR_END, CELLS_PER_SIDE)
        for col in range(CELLS_PER_SIDE)
    ),
    tuple(row * CELLS_PER_SIDE + col for row in range(CELLS_PER_SIDE) for col in range(0, _BORDER_WIDTH)),
    tuple(
        row * CELLS_PER_SIDE + col
        for row in range(CELLS_PER_SIDE)
        for col in range(_INTERIOR_END, CELLS_PER_SIDE)
    ),
)


def is_transparent_liquid(cell: int) -> bool:
    """Tell whether a liquid cell becomes transparent in the tile.

    Args:
        cell: A liquid type id, or `NO_LIQUID` for an empty cell.

    Returns:
        True for the verified liquid types in `TRANSPARENT_LIQUID_TYPES`."""
    return cell in TRANSPARENT_LIQUID_TYPES


def liquid_category_code(cell: int) -> int | None:
    """Return the liquid category byte code for one MH2O cell, or None if empty or unknown.

    Args:
        cell: A liquid type id, or `NO_LIQUID` for an empty cell.

    Returns:
        The category code (`0`, `42`, `85`, `128`, `170`, `212`, or `255`) for known liquid types, or None for
        `NO_LIQUID` or any unknown liquid type id."""
    return _LIQUID_CODE_BY_TYPE.get(cell)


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


def apply_water_transparency(
    image: Image.Image,
    cells: Sequence[int],
    depths: Sequence[int] | None = None,
) -> Image.Image:
    """Return an RGBA copy of a square tile whose liquid cells become transparent according to depth.

    Args:
        image: The tile to copy. It must be square.
        cells: The 128 x 128 liquid cells of the ADT the tile shows.
        depths: Optional 128 x 128 liquid depth values (`0..255`). When provided, shallow water and swamps blend
            smoothly so underwater reefs and sandbars show through; when None, all transparent liquids use full alpha 0.

    Returns:
        An RGBA image with the colours of `image` and alpha derived from `water_mask(cells, size, depths)`.

    Raises:
        ValueError: If `cells` or `depths` (when provided) does not hold 128 x 128 values."""
    size = image.size[0]
    rgba = image.convert("RGBA")
    rgba.putalpha(ImageChops.invert(water_mask(cells, size, depths)))
    return rgba


def clean_ocean_border_strips(cells: Sequence[int]) -> list[int]:
    """Fill artificial straight-line `NO_LIQUID` border strips on pure-ocean ADTs.

    Some open-ocean ADTs (such as `kalimdor_45..47_20`) lack `MH2O` data along one or more 1-chunk (8-cell) outer
    border strips, leaving straight opaque sea seams. When the interior (`8 <= row < 120` and `8 <= col < 120`) is
    100% transparent water, each of the four 1-chunk border strips (`north`, `south`, `west`, `east`) with at least
    75% `NO_LIQUID` cells has its `NO_LIQUID` cells replaced by `OCEAN_LIQUID_TYPE`. Small border islets below 75%
    remain intact.

    Args:
        cells: The 128 x 128 liquid cells of one ADT.

    Returns:
        A list of 128 x 128 liquid cells with qualifying ocean border strips filled, or an unmodified copy of `cells`
        if the interior contains any non-transparent cell.

    Raises:
        ValueError: If `cells` does not hold 128 x 128 values.
    """
    expected = CELLS_PER_SIDE * CELLS_PER_SIDE
    if len(cells) != expected:
        raise ValueError(f"a liquid map has {expected} cells, got {len(cells)}")

    for row in range(_BORDER_WIDTH, _INTERIOR_END):
        row_offset = row * CELLS_PER_SIDE
        for col in range(_BORDER_WIDTH, _INTERIOR_END):
            if not is_transparent_liquid(cells[row_offset + col]):
                return list(cells)

    cleaned = list(cells)
    strips_to_fill = [
        strip
        for strip in _BORDER_STRIPS
        if sum(1 for idx in strip if cells[idx] == NO_LIQUID) * 4 >= len(strip) * 3
    ]
    for strip in strips_to_fill:
        for idx in strip:
            if cleaned[idx] == NO_LIQUID:
                cleaned[idx] = OCEAN_LIQUID_TYPE
    return cleaned


def water_mask(cells: Sequence[int], size: int, depths: Sequence[int] | None = None) -> Image.Image:
    """Build the soft mask of the transparent water, at tile resolution.

    Ocean border strip artifacts are cleaned via `clean_ocean_border_strips` first. When `depths` is None, the
    128 x 128 binary mask (`255` on transparent liquid, `0` elsewhere) is upscaled with nearest neighbour and blurred by
    `FEATHER_RADIUS`. When `depths` is given, water and swamp cells interpolate linearly from `SHALLOW_WATER_MIN_MASK`
    (`depth == 0`) to `255` (`depth >= DEEP_WATER_DEPTH`), while magma/slime/tar and filled ocean border strips stay
    `255`; the grid is then upscaled with bilinear filtering for smooth reefs and sandbars before blurring.

    Args:
        cells: The 128 x 128 liquid cells of one ADT.
        size: Side of the output in pixels.
        depths: Optional 128 x 128 liquid depth values (`0..255`).

    Returns:
        A mode L image of `size` x `size` pixels: `0` on land/unknown liquid, `SHALLOW_WATER_MIN_MASK..255` on shallow
        to deep water, `255` on deep water and hazardous liquids, soft at the edges.

    Raises:
        ValueError: If `cells` or `depths` (when provided) does not hold 128 x 128 values."""
    cleaned = clean_ocean_border_strips(cells)
    cell_image = Image.new("L", (CELLS_PER_SIDE, CELLS_PER_SIDE), 0)
    if depths is None:
        cell_image.putdata([255 if is_transparent_liquid(cell) else 0 for cell in cleaned])
        upscaled = cell_image.resize((size, size), Image.Resampling.NEAREST)
        return upscaled.filter(ImageFilter.GaussianBlur(radius=FEATHER_RADIUS * size / 512))

    expected = CELLS_PER_SIDE * CELLS_PER_SIDE
    if len(depths) != expected:
        raise ValueError(f"a depth map has {expected} cells, got {len(depths)}")
    mask_values: list[int] = []
    depth_span = 255 - SHALLOW_WATER_MIN_MASK
    for idx, cell in enumerate(cleaned):
        if not is_transparent_liquid(cell):
            mask_values.append(0)
            continue
        if cells[idx] == NO_LIQUID or cell in _OPAQUE_MASK_LIQUID_TYPES:
            mask_values.append(255)
            continue
        if cell in _DEPTH_INTERPOLATED_LIQUID_TYPES:
            clamped = max(0, min(DEEP_WATER_DEPTH, depths[idx]))
            mask_values.append(round(SHALLOW_WATER_MIN_MASK + depth_span * (clamped / DEEP_WATER_DEPTH)))
            continue
        mask_values.append(255)
    cell_image.putdata(mask_values)
    upscaled = cell_image.resize((size, size), Image.Resampling.BILINEAR)
    return upscaled.filter(ImageFilter.GaussianBlur(radius=FEATHER_RADIUS * size / 512))


def liquid_category_patch(cells: Sequence[int], patch_px: int = LIQUID_MAP_CELL_PX) -> Image.Image:
    """Downsample an ADT's 128 x 128 liquid cells into a mode-L category patch.

    Ocean border strip artifacts are cleaned via `clean_ocean_border_strips` first. Each `step x step` cell block
    (`step = CELLS_PER_SIDE // patch_px`) maps to one pixel: if any non-ocean category (`LAKE`, `RIVER`, `SWAMP`,
    `MAGMA`, `SLIME`, `TAR`) appears in the block, the most frequent non-ocean category wins so small rivers and
    hazardous pools are preserved; otherwise the pixel is `LIQUID_CODE_OCEAN` (0).

    Args:
        cells: The 128 x 128 liquid cells of one ADT.
        patch_px: Side length of the square output patch in pixels; must be a positive divisor of `CELLS_PER_SIDE`.

    Returns:
        A mode-L image of `patch_px` x `patch_px` pixels holding the category code of each block.

    Raises:
        ValueError: If `cells` does not hold 128 x 128 values, or `patch_px` is non-positive or does not evenly divide
            `CELLS_PER_SIDE`."""
    if patch_px <= 0 or CELLS_PER_SIDE % patch_px != 0:
        raise ValueError(f"patch_px must be a positive divisor of {CELLS_PER_SIDE}, got {patch_px}")
    cleaned = clean_ocean_border_strips(cells)
    step = CELLS_PER_SIDE // patch_px
    pixels: list[int] = []
    for by in range(patch_px):
        row_start = by * step
        for bx in range(patch_px):
            col_start = bx * step
            counts: Counter[int] = Counter()
            for row in range(row_start, row_start + step):
                row_offset = row * CELLS_PER_SIDE
                for col in range(col_start, col_start + step):
                    code = liquid_category_code(cleaned[row_offset + col])
                    if code is not None:
                        counts[code] += 1
            special = {code: count for code, count in counts.items() if code in _SPECIAL_LIQUID_CODES}
            chosen = max(special.items(), key=lambda item: (item[1], item[0]))[0] if special else LIQUID_CODE_OCEAN
            pixels.append(chosen)
    patch = Image.new("L", (patch_px, patch_px), LIQUID_CODE_OCEAN)
    patch.putdata(pixels)
    return patch


def _encode_flow_byte(component: float) -> int:
    """Encode a unit flow vector component in `[-1.0, 1.0]` as an unsigned byte (`0..255`).

    Args:
        component: Normalized vector component in `[-1.0, 1.0]`.

    Returns:
        Byte value where `128` represents `0.0`."""
    return max(0, min(255, round((component * 0.5 + 0.5) * 255)))


def _propagate_river_flow(
    codes: list[list[int]],
    flow_x: list[list[float]],
    flow_y: list[list[float]],
    grid_w: int,
    grid_h: int,
    passes: int = FLOW_SMOOTH_PASSES,
) -> None:
    """Normalize and smooth/propagate downhill flow vectors across connected river chunks in place.

    Flat `1288` river stretches start with zero flow and inherit the continuous downstream vector from neighboring
    `RIVER` chunks over `passes` Jacobi iterations.

    Args:
        codes: `grid_h x grid_w` category code grid.
        flow_x: `grid_h x grid_w` X flow grid, updated in place.
        flow_y: `grid_h x grid_w` Y flow grid, updated in place.
        grid_w: Grid width in chunks.
        grid_h: Grid height in chunks.
        passes: Number of propagation/smoothing passes."""
    for gy in range(grid_h):
        for gx in range(grid_w):
            mag = math.hypot(flow_x[gy][gx], flow_y[gy][gx])
            if mag > 1e-6:
                flow_x[gy][gx] /= mag
                flow_y[gy][gx] /= mag
            else:
                flow_x[gy][gx] = 0.0
                flow_y[gy][gx] = 0.0

    for _ in range(passes):
        next_x = [row[:] for row in flow_x]
        next_y = [row[:] for row in flow_y]
        for gy in range(grid_h):
            for gx in range(grid_w):
                if codes[gy][gx] != LIQUID_CODE_RIVER:
                    continue
                sum_x = 0.0
                sum_y = 0.0
                for ox, oy, weight in _NEIGHBOR_OFFSETS_R1:
                    nx, ny = gx + ox, gy + oy
                    if not (0 <= nx < grid_w and 0 <= ny < grid_h):
                        continue
                    if codes[ny][nx] != LIQUID_CODE_RIVER:
                        continue
                    nvx, nvy = flow_x[ny][nx], flow_y[ny][nx]
                    if nvx == 0.0 and nvy == 0.0:
                        continue
                    sum_x += nvx * weight
                    sum_y += nvy * weight
                nbr_mag = math.hypot(sum_x, sum_y)
                if nbr_mag <= 1e-6:
                    continue
                nbr_ux = sum_x / nbr_mag
                nbr_uy = sum_y / nbr_mag
                cur_x, cur_y = flow_x[gy][gx], flow_y[gy][gx]
                if cur_x == 0.0 and cur_y == 0.0:
                    next_x[gy][gx] = nbr_ux
                    next_y[gy][gx] = nbr_uy
                    continue
                blended_x = 0.75 * cur_x + 0.25 * nbr_ux
                blended_y = 0.75 * cur_y + 0.25 * nbr_uy
                blended_mag = math.hypot(blended_x, blended_y)
                if blended_mag > 1e-6:
                    next_x[gy][gx] = blended_x / blended_mag
                    next_y[gy][gx] = blended_y / blended_mag
        flow_x[:] = next_x
        flow_y[:] = next_y


def build_map_liquid_rgb_patches(
    adt_chunks: Mapping[tuple[int, int], Sequence[ChunkLiquid | None]],
    placement: Placement,
) -> dict[tuple[int, int], Image.Image]:
    """Build 16 x 16 RGB category-and-flow patches for one map from its per-ADT `ChunkLiquid` grids.

    Freshwater (`LAKE` / `RIVER`) chunks evaluate height descent toward water/ocean neighbors within radius 1 and 2
    plus their internal `height_map` downhill gradient. Any freshwater chunk that is inherently `RIVER` (`1288`) or has
    a measurable slope is classified as `LIQUID_CODE_RIVER` (85); flat lakes stay `LIQUID_CODE_LAKE` (42). Flow vectors
    are propagated across river chunks for `FLOW_SMOOTH_PASSES` passes, normalized, and encoded into `(R, G, B)`.

    Args:
        adt_chunks: Mapping from map-local `(adt_x, adt_y)` to 256 `ChunkLiquid | None` entries (`16 x 16` row-major).
        placement: World placement of the map, providing its footprint and `(world_x, world_y)` offsets.

    Returns:
        Mapping from `(world_x, world_y)` ADT coordinates to `16 x 16` mode `"RGB"` images.

    Raises:
        LayoutError: If any `(adt_x, adt_y)` key falls outside `placement.footprint`.
        ValueError: If any ADT sequence does not contain exactly 256 chunk entries."""
    fp = placement.footprint
    grid_w = (fp.max_x - fp.min_x + 1) * CHUNKS_PER_SIDE
    grid_h = (fp.max_y - fp.min_y + 1) * CHUNKS_PER_SIDE
    expected_chunks = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE

    codes: list[list[int]] = [[LIQUID_CODE_OCEAN] * grid_w for _ in range(grid_h)]
    is_water: list[list[bool]] = [[False] * grid_w for _ in range(grid_h)]
    heights: list[list[float]] = [[0.0] * grid_w for _ in range(grid_h)]
    local_gx: list[list[float]] = [[0.0] * grid_w for _ in range(grid_h)]
    local_gy: list[list[float]] = [[0.0] * grid_w for _ in range(grid_h)]

    world_coords: dict[tuple[int, int], tuple[int, int]] = {}
    for (adt_x, adt_y), chunks in adt_chunks.items():
        world_coords[(adt_x, adt_y)] = world_cell(placement, adt_x, adt_y)
        if len(chunks) != expected_chunks:
            raise ValueError(f"ADT ({adt_x}, {adt_y}) must have {expected_chunks} chunks, got {len(chunks)}")
        base_x = (adt_x - fp.min_x) * CHUNKS_PER_SIDE
        base_y = (adt_y - fp.min_y) * CHUNKS_PER_SIDE
        for idx, chunk in enumerate(chunks):
            if chunk is None:
                continue
            code = liquid_category_code(chunk.liquid_type)
            if code is None:
                continue
            gx = base_x + (idx % CHUNKS_PER_SIDE)
            gy = base_y + (idx // CHUNKS_PER_SIDE)
            codes[gy][gx] = code
            is_water[gy][gx] = code in _WATER_CATEGORY_CODES
            heights[gy][gx] = chunk.mean_height
            local_gx[gy][gx] = chunk.grad_x
            local_gy[gy][gx] = chunk.grad_y

    flow_x: list[list[float]] = [[0.0] * grid_w for _ in range(grid_h)]
    flow_y: list[list[float]] = [[0.0] * grid_w for _ in range(grid_h)]
    for gy in range(grid_h):
        for gx in range(grid_w):
            code = codes[gy][gx]
            if code not in _FRESHWATER_CATEGORY_CODES:
                continue
            h_here = heights[gy][gx]
            dx = 0.0
            dy = 0.0
            for ox, oy, dist_sq in _NEIGHBOR_OFFSETS_R2:
                nx, ny = gx + ox, gy + oy
                if not (0 <= nx < grid_w and 0 <= ny < grid_h) or not is_water[ny][nx]:
                    continue
                diff = h_here - heights[ny][nx]
                if diff > FLOW_SLOPE_THRESHOLD:
                    dx += (ox * diff) / dist_sq
                    dy += (oy * diff) / dist_sq

            lgx = local_gx[gy][gx]
            lgy = local_gy[gy][gx]
            lg_mag = math.hypot(lgx, lgy)
            dx += lgx * TILES_PER_CHUNK_SIDE
            dy += lgy * TILES_PER_CHUNK_SIDE
            flow_len = math.hypot(dx, dy)

            if code == LIQUID_CODE_RIVER or flow_len > FLOW_SLOPE_THRESHOLD or lg_mag > FLOW_LOCAL_GRAD_EPS:
                codes[gy][gx] = LIQUID_CODE_RIVER
                flow_x[gy][gx] = dx
                flow_y[gy][gx] = dy
            else:
                codes[gy][gx] = LIQUID_CODE_LAKE

    _propagate_river_flow(codes, flow_x, flow_y, grid_w, grid_h)

    patches: dict[tuple[int, int], Image.Image] = {}
    for adt_x, adt_y in adt_chunks:
        base_x = (adt_x - fp.min_x) * CHUNKS_PER_SIDE
        base_y = (adt_y - fp.min_y) * CHUNKS_PER_SIDE
        pixels: list[tuple[int, int, int]] = []
        for cy in range(CHUNKS_PER_SIDE):
            gy = base_y + cy
            for cx in range(CHUNKS_PER_SIDE):
                gx = base_x + cx
                code = codes[gy][gx]
                if code == LIQUID_CODE_RIVER:
                    fx = flow_x[gy][gx]
                    fy = flow_y[gy][gx]
                    mag = math.hypot(fx, fy)
                    if mag > 1e-6:
                        pixels.append((code, _encode_flow_byte(fx / mag), _encode_flow_byte(fy / mag)))
                    else:
                        pixels.append((code, FLOW_NEUTRAL_BYTE, FLOW_NEUTRAL_BYTE))
                else:
                    pixels.append((code, FLOW_NEUTRAL_BYTE, FLOW_NEUTRAL_BYTE))
        patch = Image.new("RGB", (CHUNKS_PER_SIDE, CHUNKS_PER_SIDE), (LIQUID_CODE_OCEAN, FLOW_NEUTRAL_BYTE, FLOW_NEUTRAL_BYTE))
        patch.putdata(pixels)
        patches[world_coords[(adt_x, adt_y)]] = patch
    return patches


def update_world_liquid_map(
    tiles_dir: Path,
    world_size_adt: int,
    patches: dict[tuple[int, int], Image.Image],
    patch_px: int = LIQUID_MAP_CELL_PX,
) -> Path:
    """Stamp per-ADT RGB liquid category-and-flow patches onto `tiles_dir/world/liquids.png` atomically.

    If `liquids.png` already exists in mode `"RGB"` with dimensions
    `(world_size_adt * patch_px, world_size_adt * patch_px)`, its contents are preserved and only the supplied patches
    are overwritten; otherwise (including legacy mode `"L"` files) a new mode-RGB image filled with
    `(LIQUID_CODE_OCEAN, 128, 128)` is created. The file is written via `liquids.png.tmp` and replaced atomically.

    Args:
        tiles_dir: Root of the tile volume (`TILES_DIR`).
        world_size_adt: Width and height of the world grid in ADTs.
        patches: Map from `(world_x, world_y)` ADT coordinates to `patch_px` x `patch_px` RGB images.
        patch_px: Side length in pixels of each ADT patch in the world map.

    Returns:
        Path to the written `liquids.png` file.

    Raises:
        ValueError: If `world_size_adt` or `patch_px` is non-positive, or a patch coordinate or size is invalid.
        OSError: If the existing map cannot be read or the updated map cannot be written."""
    if world_size_adt <= 0 or patch_px <= 0:
        raise ValueError(f"world_size_adt and patch_px must be positive, got {world_size_adt} and {patch_px}")
    dest = tiles_dir / "world" / "liquids.png"
    target_size = (world_size_adt * patch_px, world_size_adt * patch_px)
    default_bg = (LIQUID_CODE_OCEAN, FLOW_NEUTRAL_BYTE, FLOW_NEUTRAL_BYTE)
    if dest.is_file():
        with Image.open(dest) as existing:
            if existing.size == target_size and existing.mode == "RGB":
                canvas = existing.copy()
            else:
                canvas = Image.new("RGB", target_size, default_bg)
    else:
        canvas = Image.new("RGB", target_size, default_bg)

    for (world_x, world_y), patch in patches.items():
        if not (0 <= world_x < world_size_adt and 0 <= world_y < world_size_adt):
            raise ValueError(f"patch coordinates ({world_x}, {world_y}) outside 0..{world_size_adt - 1}")
        if patch.size != (patch_px, patch_px):
            raise ValueError(
                f"patch at ({world_x}, {world_y}) has size {patch.size}, expected {(patch_px, patch_px)}"
            )
        stamp = patch if patch.mode == "RGB" else patch.convert("RGB")
        canvas.paste(stamp, (world_x * patch_px, world_y * patch_px))

    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"{dest.name}.tmp")
    canvas.save(tmp, format="PNG", optimize=True)
    os.replace(tmp, dest)
    return dest
