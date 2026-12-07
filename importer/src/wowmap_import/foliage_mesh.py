"""Binary `WMSH` v1 near-camera foliage mesh packer/parser and WebP atlas encoder."""

from __future__ import annotations

import io
import struct
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
from numpy.typing import NDArray
from PIL import Image

if TYPE_CHECKING:
    from .impostor import SpeciesMesh

WMSH_MAGIC = b"WMSH"
"""Four-byte magic header identifying a near-camera foliage mesh."""

WMSH_VERSION = 1
"""Current `WMSH` binary format version."""

WMSH_FLAG_INDEX_U32 = 1
"""Header flag indicating 32-bit unsigned indices instead of 16-bit."""

WMSH_FLAG_ATLAS_CELL_UV = 2
"""Header flag indicating multi-cell atlas wrapping (`atlas_grid >= 2`) with cell index in vertex alpha."""

WMSH_SUPPORTED_FLAGS = WMSH_FLAG_INDEX_U32 | WMSH_FLAG_ATLAS_CELL_UV
"""Bitmask of recognized `WMSH` header flags."""

WMSH_HEADER_SIZE = 32
"""Byte length of the `WMSH` header."""

WMSH_VERTEX_SIZE = 28
"""Byte length of one packed `WMSH` vertex."""

WMSH_MAX_ATLAS_SIZE = 512
"""Maximum width or height in pixels for an exported species WebP atlas."""

_HEADER_STRUCT = struct.Struct("<4sHHIIfffI")
assert _HEADER_STRUCT.size == WMSH_HEADER_SIZE

_VERTEX_DTYPE = np.dtype(
    [
        ("x", "<f4"),
        ("y", "<f4"),
        ("z", "<f4"),
        ("u", "<f4"),
        ("v", "<f4"),
        ("nx", "i1"),
        ("ny", "i1"),
        ("nz", "i1"),
        ("ao", "u1"),
        ("r", "u1"),
        ("g", "u1"),
        ("b", "u1"),
        ("a", "u1"),
    ],
    align=False,
)
assert _VERTEX_DTYPE.itemsize == WMSH_VERTEX_SIZE


@dataclass(frozen=True, slots=True)
class NearFoliageMesh:
    """Decoded `WMSH` v1 near-camera foliage mesh.

    Attributes:
        version: Binary format version (`1`).
        flags: Format flags (`WMSH_FLAG_INDEX_U32`, `WMSH_FLAG_ATLAS_CELL_UV`).
        half_extent_yards: Impostor framing half-extent in yards.
        center_z_yards: Vertical center of the impostor box in yards.
        height_yards: Total model height in yards.
        positions: `(V, 3)` deduplicated local positions in yards (`float32`).
        uvs: `(V, 2)` texture coordinates (`float32`).
        normals: `(V, 3)` decoded unit-range normals (`float32`).
        ao: `(V,)` decoded per-vertex ambient visibility in `[0, 1]` (`float32`).
        colors: `(V, 4)` RGBA vertex colors in `0..255` (`uint8`).
        indices: `(I,)` triangle indices (`uint16` or `uint32`).
        atlas_grid: Sub-textures per atlas side (`1` for single-texture repeat, `2..4` for tiled atlases).
    """

    version: int
    flags: int
    half_extent_yards: float
    center_z_yards: float
    height_yards: float
    positions: NDArray[np.float32]
    uvs: NDArray[np.float32]
    normals: NDArray[np.float32]
    ao: NDArray[np.float32]
    colors: NDArray[np.uint8]
    indices: NDArray[np.uint16] | NDArray[np.uint32]
    atlas_grid: int = 1


def pack_wmesh(
    mesh: SpeciesMesh,
    *,
    half_extent_yards: float,
    center_z_yards: float,
    height_yards: float,
) -> bytes:
    """Pack a `SpeciesMesh` into the binary `WMSH` v1 format with vertex deduplication.

    Args:
        mesh: Centered species mesh from `load_species_mesh`.
        half_extent_yards: Impostor framing half-extent in yards.
        center_z_yards: Vertical center of the impostor box in yards.
        height_yards: Total model height in yards.

    Returns:
        Serialized `WMSH` binary payload.

    Raises:
        ValueError: If input array shapes, `atlas_grid`, or `uv_cells` are incompatible.
    """
    positions = np.asarray(mesh.positions, dtype=np.float32)
    uvs = np.asarray(mesh.uvs, dtype=np.float32)
    normals = np.asarray(mesh.normals, dtype=np.float32)
    colors = np.asarray(mesh.colors, dtype=np.float32)
    ao = np.asarray(mesh.ao, dtype=np.float32)
    atlas_grid = int(mesh.atlas_grid)
    if atlas_grid < 1 or atlas_grid > 4:
        raise ValueError(f"atlas_grid must be in 1..4, got {atlas_grid}")

    corner_count = positions.shape[0]
    if positions.ndim != 2 or positions.shape[1] != 3:
        raise ValueError(f"positions must have shape (N, 3), got {positions.shape}")
    if uvs.shape != (corner_count, 2):
        raise ValueError(f"uvs must have shape ({corner_count}, 2), got {uvs.shape}")
    if normals.shape != (corner_count, 3):
        raise ValueError(f"normals must have shape ({corner_count}, 3), got {normals.shape}")
    if colors.ndim != 2 or colors.shape[0] != corner_count or colors.shape[1] not in (3, 4):
        raise ValueError(f"colors must have shape ({corner_count}, 3|4), got {colors.shape}")
    if ao.shape != (corner_count,):
        raise ValueError(f"ao must have shape ({corner_count},), got {ao.shape}")

    uv_cells: NDArray[np.uint8] | None = None
    if atlas_grid >= 2:
        if mesh.uv_cells is None:
            raise ValueError(f"uv_cells is required when atlas_grid={atlas_grid}")
        uv_cells_raw = np.asarray(mesh.uv_cells)
        if uv_cells_raw.shape != (corner_count,):
            raise ValueError(f"uv_cells must have shape ({corner_count},), got {uv_cells_raw.shape}")
        if corner_count > 0 and (int(uv_cells_raw.min()) < 0 or int(uv_cells_raw.max()) >= atlas_grid * atlas_grid):
            raise ValueError(f"uv_cells values must be in 0..{atlas_grid * atlas_grid - 1}")
        uv_cells = uv_cells_raw.astype(np.uint8)

    if corner_count == 0:
        empty_flags = WMSH_FLAG_ATLAS_CELL_UV if atlas_grid >= 2 else 0
        empty_grid = atlas_grid if atlas_grid >= 2 else 0
        return _HEADER_STRUCT.pack(
            WMSH_MAGIC,
            WMSH_VERSION,
            empty_flags,
            0,
            0,
            float(half_extent_yards),
            float(center_z_yards),
            float(height_yards),
            empty_grid,
        )

    verts = np.empty(corner_count, dtype=_VERTEX_DTYPE)
    verts["x"] = positions[:, 0]
    verts["y"] = positions[:, 1]
    verts["z"] = positions[:, 2]
    verts["u"] = uvs[:, 0]
    verts["v"] = uvs[:, 1]

    quant_normals = np.rint(np.clip(normals, -1.0, 1.0) * 127.0).astype(np.int8)
    verts["nx"] = quant_normals[:, 0]
    verts["ny"] = quant_normals[:, 1]
    verts["nz"] = quant_normals[:, 2]

    verts["ao"] = np.rint(np.clip(ao, 0.0, 1.0) * 255.0).astype(np.uint8)

    quant_rgb = np.rint(np.clip(colors[:, :3], 0.0, 1.0) * 255.0).astype(np.uint8)
    verts["r"] = quant_rgb[:, 0]
    verts["g"] = quant_rgb[:, 1]
    verts["b"] = quant_rgb[:, 2]
    if uv_cells is not None:
        verts["a"] = uv_cells
    elif colors.shape[1] == 4:
        verts["a"] = np.rint(np.clip(colors[:, 3], 0.0, 1.0) * 255.0).astype(np.uint8)
    else:
        verts["a"] = 255

    unique_verts, inverse = np.unique(verts, return_inverse=True)
    vertex_count = int(unique_verts.shape[0])
    index_count = int(inverse.shape[0])
    flags = WMSH_FLAG_INDEX_U32 if vertex_count > 0xFFFF else 0
    if atlas_grid >= 2:
        flags |= WMSH_FLAG_ATLAS_CELL_UV
    grid_field = atlas_grid if atlas_grid >= 2 else 0
    index_dtype = np.dtype("<u4") if (flags & WMSH_FLAG_INDEX_U32) else np.dtype("<u2")
    index_bytes = np.asarray(inverse, dtype=index_dtype).tobytes()

    header = _HEADER_STRUCT.pack(
        WMSH_MAGIC,
        WMSH_VERSION,
        flags,
        vertex_count,
        index_count,
        float(half_extent_yards),
        float(center_z_yards),
        float(height_yards),
        grid_field,
    )
    return header + unique_verts.tobytes() + index_bytes


def parse_wmesh(data: bytes) -> NearFoliageMesh:
    """Parse and validate a `WMSH` v1 binary payload.

    Args:
        data: Raw `.wmesh` bytes.

    Returns:
        Decoded `NearFoliageMesh`.

    Raises:
        ValueError: If the magic, version, flags, byte length, or index bounds are invalid.
    """
    if len(data) < WMSH_HEADER_SIZE:
        raise ValueError(f"WMSH payload needs at least {WMSH_HEADER_SIZE} bytes, got {len(data)}")

    (
        magic,
        version,
        flags,
        vertex_count,
        index_count,
        half_extent_yards,
        center_z_yards,
        height_yards,
        grid_field,
    ) = _HEADER_STRUCT.unpack_from(data, 0)

    if magic != WMSH_MAGIC:
        raise ValueError(f"invalid WMSH magic: {magic!r}")
    if version != WMSH_VERSION:
        raise ValueError(f"unsupported WMSH version: {version}")
    if flags & ~WMSH_SUPPORTED_FLAGS:
        raise ValueError(f"unsupported WMSH flags: {flags:#x}")

    if flags & WMSH_FLAG_ATLAS_CELL_UV:
        if grid_field < 2 or grid_field > 4:
            raise ValueError(f"invalid WMSH atlas_grid {grid_field} for WMSH_FLAG_ATLAS_CELL_UV")
        atlas_grid = int(grid_field)
    else:
        atlas_grid = 1

    use_u32 = bool(flags & WMSH_FLAG_INDEX_U32)
    if not use_u32 and vertex_count > 0xFFFF:
        raise ValueError(f"WMSH vertex count {vertex_count} exceeds uint16 range without WMSH_FLAG_INDEX_U32")

    index_stride = 4 if use_u32 else 2
    vertex_bytes_len = vertex_count * WMSH_VERTEX_SIZE
    index_bytes_len = index_count * index_stride
    expected_size = WMSH_HEADER_SIZE + vertex_bytes_len + index_bytes_len
    if len(data) != expected_size:
        raise ValueError(f"WMSH length mismatch: expected {expected_size} bytes, got {len(data)}")

    vertex_offset = WMSH_HEADER_SIZE
    index_offset = vertex_offset + vertex_bytes_len

    verts = np.frombuffer(data, dtype=_VERTEX_DTYPE, count=vertex_count, offset=vertex_offset)
    index_dtype = np.dtype("<u4") if use_u32 else np.dtype("<u2")
    indices = np.frombuffer(data, dtype=index_dtype, count=index_count, offset=index_offset).copy()

    if index_count > 0 and (vertex_count == 0 or int(indices.max()) >= vertex_count):
        raise ValueError("WMSH index exceeds vertex_count")

    positions = np.stack([verts["x"], verts["y"], verts["z"]], axis=1).astype(np.float32, copy=True)
    uvs = np.stack([verts["u"], verts["v"]], axis=1).astype(np.float32, copy=True)
    normals = np.stack([verts["nx"], verts["ny"], verts["nz"]], axis=1).astype(np.float32) / 127.0
    ao = verts["ao"].astype(np.float32) / 255.0
    colors = np.stack([verts["r"], verts["g"], verts["b"], verts["a"]], axis=1).astype(np.uint8, copy=True)

    return NearFoliageMesh(
        version=version,
        flags=flags,
        half_extent_yards=half_extent_yards,
        center_z_yards=center_z_yards,
        height_yards=height_yards,
        positions=positions,
        uvs=uvs,
        normals=normals,
        ao=ao,
        colors=colors,
        indices=indices,
        atlas_grid=atlas_grid,
    )


def encode_species_atlas_webp(atlas: Image.Image, max_size: int = WMSH_MAX_ATLAS_SIZE) -> bytes:
    """Resize if needed and encode a species RGBA texture atlas as WebP.

    Args:
        atlas: Source species texture atlas.
        max_size: Maximum width or height in pixels; aspect ratio is preserved when downscaling.

    Returns:
        WebP-encoded RGBA bytes.

    Raises:
        ValueError: If `max_size <= 0`.
    """
    if max_size <= 0:
        raise ValueError(f"max_size must be positive, got {max_size}")

    image = atlas if atlas.mode == "RGBA" else atlas.convert("RGBA")
    width, height = image.size
    if width > max_size or height > max_size:
        scale = min(max_size / width, max_size / height)
        new_width = max(1, round(width * scale))
        new_height = max(1, round(height * scale))
        image = image.resize((new_width, new_height), Image.Resampling.LANCZOS)

    buffer = io.BytesIO()
    image.save(buffer, format="WEBP", quality=88, method=4, exact=True)
    return buffer.getvalue()
