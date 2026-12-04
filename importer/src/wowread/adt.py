"""ADT root file: the liquid (MH2O) chunk, as a per-cell liquid map of one 64 x 64 ADT.

An ADT is split into 16 x 16 map chunks (MCNK), and each chunk into 8 x 8 liquid tiles, so one ADT has 128 x 128 liquid
cells. The MH2O chunk (wowdev.wiki, ADT/v18) holds, for each of the 256 chunks, a header with the offset of its liquid
instances. Each instance names a liquid type id, a rectangle of tiles and an optional bitmap of the tiles that really
hold liquid.

Verified on the Forever client (build 1.60.1.71139) on 2026-11-29: the offsets count from the first byte after the
chunk header (the payload), the 256 chunk headers take 12 bytes each, an instance takes 24 bytes, and the liquid type is
a uint16 (ids seen up to 1250), so every cell stores a full uint16. Exists bitmaps are one uint64 per chunk: bit
(row * 8 + column) is set when that tile holds liquid.

This module only parses bytes. It does not decide what a liquid type means: that is the importer's business.
"""

from __future__ import annotations

import math
import struct
from array import array
from dataclasses import dataclass
from struct import Struct

from .errors import FormatError
from .wdt import iter_chunks

CHUNKS_PER_SIDE = 16  # map chunks (MCNK) in one ADT, per side
TILES_PER_CHUNK_SIDE = 8  # liquid tiles in one map chunk, per side
CELLS_PER_SIDE = CHUNKS_PER_SIDE * TILES_PER_CHUNK_SIDE  # 128 liquid cells per ADT side
NO_LIQUID = 0xFFFF  # cell value when the cell holds no liquid; any other value is a liquid type id

_CHUNK_HEADER = Struct("<3I")  # offset_instances, layer_count, offset_attributes
_INSTANCE = Struct("<HHffBBBBII")  # liquid_type, vertex_format, min/max height, x, y, width, height, exists, vertices
_EXISTS_BITMAP = Struct("<Q")

_RIVER_LIQUID_TYPES = frozenset({1288})
_LAKE_LIQUID_TYPES = frozenset({5, 1240, 1306, 1319, 1320, 1324, 1325, 1337, 1343})
_OCEAN_LIQUID_TYPES = frozenset({1250})
_SPECIAL_LIQUID_TYPES = frozenset({7, 1267, 1268, 1269, 1284, 1297, 1313, 1338, 1339, 1340, 1345, 1347, 1348, 1349})
_LVF_BY_BYTES_PER_VERTEX: dict[int, int] = {5: 0, 8: 1, 1: 2, 9: 3}
_DEPTH_OFFSET_MULTIPLIER: dict[int, int] = {0: 4, 2: 0, 3: 8}


@dataclass(frozen=True, slots=True)
class ChunkLiquid:
    """Predominant MH2O liquid summary for one MCNK map chunk.

    Attributes:
        liquid_type: Predominant liquid type id (uint16) in the chunk.
        mean_height: Mean surface height in yards from active vertices or instance header bounds.
        grad_x: Downhill gradient X component (`-dh/dx`, positive = East) in yards per liquid tile.
        grad_y: Downhill gradient Y component (`-dh/dy`, positive = South) in yards per liquid tile.
    """

    liquid_type: int
    mean_height: float
    grad_x: float
    grad_y: float


def parse_liquid_cells(mh2o_payload: bytes | memoryview) -> array:
    """Parse the MH2O chunk payload into the 128 x 128 liquid cells of one ADT.

    Each cell is `NO_LIQUID` or the liquid type id of the instance covering it. Where two layers overlap, the later
    instance wins.

    Args:
        mh2o_payload: The payload of the MH2O chunk, the bytes after its 8-byte header.

    Returns:
        An unsigned 16-bit array of 128 * 128 values, row-major (index = y * 128 + x).

    Raises:
        FormatError: If the chunk headers are truncated, an instance or bitmap runs past the payload, a rectangle leaves
            its 8 x 8 chunk, or a liquid type equals `NO_LIQUID`.
    """
    payload = memoryview(mh2o_payload)
    cells = array("H", [NO_LIQUID]) * (CELLS_PER_SIDE * CELLS_PER_SIDE)
    headers_size = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE * _CHUNK_HEADER.size
    if len(payload) < headers_size:
        raise FormatError(f"MH2O payload is {len(payload)} bytes, the 256 chunk headers need {headers_size}")

    for chunk_index in range(CHUNKS_PER_SIDE * CHUNKS_PER_SIDE):
        offset_instances, layer_count, _ = _CHUNK_HEADER.unpack_from(payload, chunk_index * _CHUNK_HEADER.size)
        chunk_x = chunk_index % CHUNKS_PER_SIDE
        chunk_y = chunk_index // CHUNKS_PER_SIDE
        for layer in range(layer_count):
            instance_at = offset_instances + layer * _INSTANCE.size
            if instance_at + _INSTANCE.size > len(payload):
                raise FormatError(f"MH2O instance of chunk {chunk_index} runs past the payload")
            (liquid_type, _format, _min_h, _max_h, x_off, y_off, width, height, exists_at, _vertices) = (
                _INSTANCE.unpack_from(payload, instance_at)
            )
            if x_off + width > TILES_PER_CHUNK_SIDE or y_off + height > TILES_PER_CHUNK_SIDE:
                raise FormatError(f"MH2O instance of chunk {chunk_index} leaves its 8 x 8 tiles")
            exists = _exists_mask(payload, exists_at)
            value = _liquid_value(liquid_type)
            for tile_y in range(y_off, y_off + height):
                for tile_x in range(x_off, x_off + width):
                    if exists is not None and not (exists >> (tile_y * TILES_PER_CHUNK_SIDE + tile_x)) & 1:
                        continue
                    x = chunk_x * TILES_PER_CHUNK_SIDE + tile_x
                    y = chunk_y * TILES_PER_CHUNK_SIDE + tile_y
                    cells[y * CELLS_PER_SIDE + x] = value
    return cells


def read_liquid_cells(root_adt: bytes | memoryview) -> array | None:
    """Return the liquid cells of an ADT root file.

    Args:
        root_adt: The bytes of the ADT root file.

    Returns:
        The 128 x 128 liquid cells as in `parse_liquid_cells`, or None when the file has no MH2O chunk (no liquid at
        all).

    Raises:
        FormatError: If the top-level chunks are truncated or the MH2O payload is malformed.
    """
    for chunk_id, payload in iter_chunks(root_adt):
        if chunk_id == "MH2O":
            return parse_liquid_cells(payload)
    return None


def _exists_mask(payload: memoryview, exists_at: int) -> int | None:
    """Read the exists bitmap of one liquid instance.

    Args:
        payload: The MH2O payload.
        exists_at: Offset of the bitmap in the payload, or 0 when the instance has no bitmap.

    Returns:
        The 64-bit bitmap, or None when the instance has no bitmap (every tile of its rectangle holds liquid).

    Raises:
        FormatError: If the bitmap runs past the end of the payload.
    """
    if exists_at == 0:
        return None
    if exists_at + _EXISTS_BITMAP.size > len(payload):
        raise FormatError("MH2O exists bitmap runs past the payload")
    (mask,) = _EXISTS_BITMAP.unpack_from(payload, exists_at)
    return mask


def _liquid_value(liquid_type: int) -> int:
    """Check that a liquid type id can be stored in a cell and return it.

    Args:
        liquid_type: The liquid type id of an instance (uint16).

    Returns:
        The id, unchanged.

    Raises:
        FormatError: If the id equals `NO_LIQUID`, which is reserved for empty cells.
    """
    if liquid_type == NO_LIQUID:
        raise FormatError(f"liquid type {liquid_type} is reserved for empty cells")
    return liquid_type


def _liquid_priority(liquid_type: int) -> int:
    """Return layer priority tier so special liquids and rivers beat lakes and oceans.

    Args:
        liquid_type: Liquid type id (uint16).

    Returns:
        Integer tier (4 = special, 3 = river, 2 = lake/spring, 1 = ocean, 0 = unknown).
    """
    if liquid_type in _SPECIAL_LIQUID_TYPES:
        return 4
    if liquid_type in _RIVER_LIQUID_TYPES:
        return 3
    if liquid_type in _LAKE_LIQUID_TYPES:
        return 2
    if liquid_type in _OCEAN_LIQUID_TYPES:
        return 1
    return 0


def _fit_plane_gradient(points: list[tuple[float, float, float]]) -> tuple[float, float] | None:
    """Fit `h(x, y) = a*x + b*y + c` by least squares on `(vx, vy, h)` points.

    Args:
        points: Active vertex coordinates and heights `(vx, vy, height)` in tile units (`+x` East, `+y` South).

    Returns:
        Tuple `(dh_dx, dh_dy)` in yards per liquid tile, or None when points are fewer than 3 or collinear.
    """
    n = len(points)
    if n < 3:
        return None
    mx = sum(p[0] for p in points) / n
    my = sum(p[1] for p in points) / n
    mh = sum(p[2] for p in points) / n
    sxx = sum((p[0] - mx) ** 2 for p in points)
    syy = sum((p[1] - my) ** 2 for p in points)
    sxy = sum((p[0] - mx) * (p[1] - my) for p in points)
    sxh = sum((p[0] - mx) * (p[2] - mh) for p in points)
    syh = sum((p[1] - my) * (p[2] - mh) for p in points)
    det = sxx * syy - sxy * sxy
    if abs(det) < 1e-9:
        return None
    return (sxh * syy - syh * sxy) / det, (syh * sxx - sxh * sxy) / det


def _infer_lvf(lvf: int, vertices_at: int, nv: int, next_start: dict[int, int]) -> int | None:
    """Infer the MH2O liquid vertex format (LVF) from the instance header or vertex block size.

    Args:
        lvf: `liquid_object_or_lvf` field from the instance header.
        vertices_at: Payload offset of the vertex data block, or 0 when absent.
        nv: Vertex count `(width + 1) * (height + 1)` in the instance grid.
        next_start: Mapping from each known block offset to the immediately following block offset.

    Returns:
        Inferred LVF (`0`, `1`, `2`, or `3`) when determinable, or None otherwise.
    """
    if lvf < 42:
        return lvf
    if not vertices_at or nv <= 0 or vertices_at not in next_start:
        return None
    vert_bytes = next_start[vertices_at] - vertices_at
    if vert_bytes % nv != 0:
        return None
    return _LVF_BY_BYTES_PER_VERTEX.get(vert_bytes // nv)


def _collect_mh2o_instances(
    payload: memoryview,
) -> tuple[list[list[tuple[int, int, float, float, int, int, int, int, int, int]]], dict[int, int]]:
    """Collect raw MH2O instances per chunk and compute block boundary offsets.

    Args:
        payload: Raw MH2O chunk payload.

    Returns:
        Tuple `(raw_by_chunk, next_start)` with 256 per-chunk instance lists and sorted block end offsets.

    Raises:
        FormatError: If chunk headers are truncated, an instance runs past the payload, a rectangle leaves its
            8 x 8 chunk, or a liquid type equals `NO_LIQUID`.
    """
    chunk_count = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE
    headers_size = chunk_count * _CHUNK_HEADER.size
    if len(payload) < headers_size:
        raise FormatError(f"MH2O payload is {len(payload)} bytes, the 256 chunk headers need {headers_size}")

    raw_by_chunk: list[list[tuple[int, int, float, float, int, int, int, int, int, int]]] = [
        [] for _ in range(chunk_count)
    ]
    block_starts: set[int] = {len(payload)}

    for chunk_index in range(chunk_count):
        offset_instances, layer_count, offset_attributes = _CHUNK_HEADER.unpack_from(
            payload, chunk_index * _CHUNK_HEADER.size
        )
        if offset_instances:
            block_starts.add(offset_instances)
        if offset_attributes:
            block_starts.add(offset_attributes)
        for layer in range(layer_count):
            instance_at = offset_instances + layer * _INSTANCE.size
            if instance_at + _INSTANCE.size > len(payload):
                raise FormatError(f"MH2O instance of chunk {chunk_index} runs past the payload")
            liquid_type, lvf, min_h, max_h, x_off, y_off, width, height, exists_at, vertices_at = (
                _INSTANCE.unpack_from(payload, instance_at)
            )
            if x_off + width > TILES_PER_CHUNK_SIDE or y_off + height > TILES_PER_CHUNK_SIDE:
                raise FormatError(f"MH2O instance of chunk {chunk_index} leaves its 8 x 8 tiles")
            value = _liquid_value(liquid_type)
            if exists_at:
                block_starts.add(exists_at)
            if vertices_at:
                block_starts.add(vertices_at)
            raw_by_chunk[chunk_index].append(
                (value, lvf, min_h, max_h, x_off, y_off, width, height, exists_at, vertices_at)
            )

    sorted_starts = sorted(block_starts)
    next_start = {sorted_starts[i]: sorted_starts[i + 1] for i in range(len(sorted_starts) - 1)}
    return raw_by_chunk, next_start


def _instance_depth_map(
    payload: memoryview,
    next_start: dict[int, int],
    *,
    lvf: int,
    width: int,
    height: int,
    vertices_at: int,
) -> memoryview | None:
    """Return the `(width + 1) * (height + 1)` uint8 `depth_map` slice for one instance, or None when absent.

    Args:
        payload: Raw MH2O chunk payload.
        next_start: Mapping from each known block offset to the immediately following block offset.
        lvf: `liquid_object_or_lvf` field from the instance header.
        width: Tile width of the instance rectangle.
        height: Tile height of the instance rectangle.
        vertices_at: Payload offset of the vertex data block, or 0.

    Returns:
        A `memoryview` of `(width + 1) * (height + 1)` depth bytes (`0..255`), or None when the instance has no
        `depth_map` (`LVF 1`, `vertices_at == 0`, unknown format, or truncated block).
    """
    if not vertices_at:
        return None
    nv = (width + 1) * (height + 1)
    if nv <= 0:
        return None
    inferred_lvf = _infer_lvf(lvf, vertices_at, nv, next_start)
    multiplier = _DEPTH_OFFSET_MULTIPLIER.get(inferred_lvf) if inferred_lvf is not None else None
    if multiplier is None:
        return None
    depth_at = vertices_at + multiplier * nv
    block_end = min(len(payload), next_start.get(vertices_at, len(payload)))
    if depth_at + nv > block_end:
        return None
    return payload[depth_at : depth_at + nv]


def _summarize_instance(
    payload: memoryview,
    next_start: dict[int, int],
    *,
    liquid_type: int,
    lvf: int,
    min_h: float,
    max_h: float,
    x_off: int,
    y_off: int,
    width: int,
    height: int,
    exists_at: int,
    vertices_at: int,
) -> tuple[int, ChunkLiquid] | None:
    """Extract active tile count, mean height, and downhill gradient for one SMLiquidInstance.

    Args:
        payload: Raw MH2O chunk payload.
        next_start: Mapping from each known block offset to the immediately following block offset.
        liquid_type: Instance liquid type id (uint16).
        lvf: `liquid_object_or_lvf` field from the instance header.
        min_h: `min_height_level` from the instance header.
        max_h: `max_height_level` from the instance header.
        x_off: Starting tile column inside the 8 x 8 chunk.
        y_off: Starting tile row inside the 8 x 8 chunk.
        width: Tile width of the instance rectangle.
        height: Tile height of the instance rectangle.
        exists_at: Payload offset of the 64-bit exists bitmap, or 0.
        vertices_at: Payload offset of the vertex data block, or 0.

    Returns:
        `(active_tile_count, ChunkLiquid)`, or None when the instance has zero active tiles.

    Raises:
        FormatError: If the exists bitmap runs past the payload.
    """
    exists = _exists_mask(payload, exists_at)
    active_verts: set[tuple[int, int]] = set()
    active_count = 0
    for ty in range(y_off, y_off + height):
        for tx in range(x_off, x_off + width):
            if exists is not None and not ((exists >> (ty * TILES_PER_CHUNK_SIDE + tx)) & 1):
                continue
            active_count += 1
            lx, ly = tx - x_off, ty - y_off
            active_verts.add((lx, ly))
            active_verts.add((lx + 1, ly))
            active_verts.add((lx, ly + 1))
            active_verts.add((lx + 1, ly + 1))
    if active_count == 0:
        return None

    safe_min = min_h if math.isfinite(min_h) else 0.0
    safe_max = max_h if math.isfinite(max_h) else safe_min
    mean_height = (safe_min + safe_max) * 0.5
    grad_x = 0.0
    grad_y = 0.0

    nv = (width + 1) * (height + 1)
    inferred_lvf = _infer_lvf(lvf, vertices_at, nv, next_start)

    if vertices_at and nv > 0 and inferred_lvf in (0, 1, 3) and vertices_at + nv * 4 <= len(payload):
        heights = struct.unpack_from(f"<{nv}f", payload, vertices_at)
        pts: list[tuple[float, float, float]] = []
        for vx, vy in active_verts:
            idx = vy * (width + 1) + vx
            if 0 <= idx < nv:
                hv = heights[idx]
                if math.isfinite(hv):
                    pts.append((float(vx), float(vy), hv))
        if pts:
            hs = [p[2] for p in pts]
            mean_height = sum(hs) / len(hs)
            if (safe_max - safe_min) > 0.01 or (max(hs) - min(hs)) > 0.01:
                fitted = _fit_plane_gradient(pts)
                if fitted is not None:
                    # Negate uphill gradient (+dh/dx, +dh/dy) so flow points downhill (-grad h).
                    grad_x = -fitted[0]
                    grad_y = -fitted[1]

    return active_count, ChunkLiquid(
        liquid_type=liquid_type,
        mean_height=mean_height,
        grad_x=grad_x,
        grad_y=grad_y,
    )


def parse_mh2o_chunks(mh2o_payload: bytes | memoryview) -> list[ChunkLiquid | None]:
    """Parse an MH2O chunk payload into per-MCNK chunk liquid summaries with heights and downhill gradients.

    When a chunk has multiple layers, special liquids (magma, slime, tar, swamp) take priority over river (`1288`),
    river takes priority over lakes/springs, and lakes take priority over ocean (`1250`). Ties within the same tier
    are broken by active cell count, then by later layer index.

    Args:
        mh2o_payload: The payload of the MH2O chunk, the bytes after its 8-byte header.

    Returns:
        A list of 256 entries (`ChunkLiquid` or None), row-major (`chunk_y * 16 + chunk_x`).

    Raises:
        FormatError: If chunk headers are truncated, an instance or bitmap runs past the payload, a rectangle leaves
            its 8 x 8 chunk, or a liquid type equals `NO_LIQUID`.
    """
    payload = memoryview(mh2o_payload)
    chunk_count = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE
    raw_by_chunk, next_start = _collect_mh2o_instances(payload)

    out: list[ChunkLiquid | None] = [None] * chunk_count
    for chunk_index, instances in enumerate(raw_by_chunk):
        if not instances:
            continue
        best_rank: tuple[int, int, int] | None = None
        best_summary: ChunkLiquid | None = None
        for layer_idx, (value, lvf, min_h, max_h, x_off, y_off, width, height, exists_at, vertices_at) in enumerate(
            instances
        ):
            summarized = _summarize_instance(
                payload,
                next_start,
                liquid_type=value,
                lvf=lvf,
                min_h=min_h,
                max_h=max_h,
                x_off=x_off,
                y_off=y_off,
                width=width,
                height=height,
                exists_at=exists_at,
                vertices_at=vertices_at,
            )
            if summarized is None:
                continue
            active_count, summary = summarized
            rank = (_liquid_priority(value), active_count, layer_idx)
            if best_rank is None or rank > best_rank:
                best_rank = rank
                best_summary = summary
        out[chunk_index] = best_summary
    return out


def read_mh2o_chunks(root_adt: bytes | memoryview) -> list[ChunkLiquid | None] | None:
    """Return the per-chunk MH2O liquid summaries of an ADT root file.

    Args:
        root_adt: The bytes of the ADT root file.

    Returns:
        The 256 `ChunkLiquid | None` entries as in `parse_mh2o_chunks`, or None when the file has no MH2O chunk.

    Raises:
        FormatError: If the top-level chunks are truncated or the MH2O payload is malformed.
    """
    for chunk_id, payload in iter_chunks(root_adt):
        if chunk_id == "MH2O":
            return parse_mh2o_chunks(payload)
    return None


def parse_liquid_depths(payload: bytes | memoryview) -> list[int]:
    """Parse the MH2O chunk payload into the 128 x 128 liquid depth values of one ADT.

    Each active liquid cell receives the rounded average of its 4 corner vertex depths (`0..255`) from the instance
    `depth_map` (`LVF 0`, `LVF 2`, or `LVF 3`). Cells covered by instances without a `depth_map` (`LVF 1`,
    `offset_vertex_data == 0`, or unknown vertex format) receive `255`. Empty (`NO_LIQUID`) cells remain `0`. Where
    two layers overlap, the later instance wins.

    Args:
        payload: The payload of the MH2O chunk, the bytes after its 8-byte header.

    Returns:
        A list of 128 * 128 integers in `0..255`, row-major (`index = y * 128 + x`).

    Raises:
        FormatError: If chunk headers are truncated, an instance or bitmap runs past the payload, a rectangle leaves
            its 8 x 8 chunk, or a liquid type equals `NO_LIQUID`.
    """
    view = memoryview(payload)
    raw_by_chunk, next_start = _collect_mh2o_instances(view)
    depths = [0] * (CELLS_PER_SIDE * CELLS_PER_SIDE)

    for chunk_index, instances in enumerate(raw_by_chunk):
        if not instances:
            continue
        chunk_x = chunk_index % CHUNKS_PER_SIDE
        chunk_y = chunk_index // CHUNKS_PER_SIDE
        for _value, lvf, _min_h, _max_h, x_off, y_off, width, height, exists_at, vertices_at in instances:
            exists = _exists_mask(view, exists_at)
            depth_map = _instance_depth_map(
                view,
                next_start,
                lvf=lvf,
                width=width,
                height=height,
                vertices_at=vertices_at,
            )
            stride = width + 1
            for tile_y in range(y_off, y_off + height):
                for tile_x in range(x_off, x_off + width):
                    if exists is not None and not ((exists >> (tile_y * TILES_PER_CHUNK_SIDE + tile_x)) & 1):
                        continue
                    if depth_map is None:
                        cell_depth = 255
                    else:
                        lx = tile_x - x_off
                        ly = tile_y - y_off
                        row0 = ly * stride + lx
                        row1 = row0 + stride
                        cell_depth = round(
                            (depth_map[row0] + depth_map[row0 + 1] + depth_map[row1] + depth_map[row1 + 1]) / 4
                        )
                    x = chunk_x * TILES_PER_CHUNK_SIDE + tile_x
                    y = chunk_y * TILES_PER_CHUNK_SIDE + tile_y
                    depths[y * CELLS_PER_SIDE + x] = cell_depth
    return depths


def read_liquid_depths(data: bytes | memoryview) -> list[int] | None:
    """Return the liquid depth map of an ADT root file.

    Args:
        data: The bytes of the ADT root file.

    Returns:
        The 128 x 128 liquid depth values (`0..255`) as in `parse_liquid_depths`, or None when the file has no MH2O
        chunk.

    Raises:
        FormatError: If the top-level chunks are truncated or the MH2O payload is malformed.
    """
    for chunk_id, payload in iter_chunks(data):
        if chunk_id == "MH2O":
            return parse_liquid_depths(payload)
    return None
