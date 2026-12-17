"""Low-poly 3D building and world-object mesh baking (`WMB2` tiles, compact WebP textures, and `index.json`).

Reads each map's WDT `MAID` and non-excluded `_obj0.adt` `MODF` (WMO) and `MDDF` (M2) chunks, deduplicates placements
across ADTs by `unique_id`, resolves WMO groups and lowest-poly valid M2 `.skin` LODs (simplifying large meshes via
UV-preserving pure-NumPy grid vertex clustering at 1.0 yd), filters small/billboard M2 props, computes average BLP
diffuse colors per material, exports compact 512px WebP textures to `/tiles/3d/tex/{fdid}.webp` (RGB for opaque WMO/M2
surfaces, RGBA with `exact=True` for `blending_mode >= 1` M2 foliage/fences), transforms meshes to `wow:world`
normalized coordinates + 1:1 height-compensated yard elevations (exempting mega-city WMOs), and writes batched
`/tiles/3d/{wx}_{wy}.wmb` plus `/tiles/3d/index.json` atomically.
"""

from __future__ import annotations

import json
import logging
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from struct import Struct

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from wowread.blp import decode_blp
from wowread.errors import EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError
from wowread.listfile import Listfile
from wowread.m2 import M2Header, M2SkinMesh, MddfEntry, mddf_to_world_coords, parse_m2, parse_obj0_mddf, parse_skin
from wowread.storage import CascStorage
from wowread.wdt import parse_maid
from wowread.wmo import (
    ADT_SIZE_YARDS,
    ModfEntry,
    WmoRoot,
    modf_to_world_coords,
    parse_obj0_modf,
    parse_wmo_group,
    parse_wmo_root,
)

from . import telemetry
from .maps import internal_name
from .maps_db import touch_map_imported_at
from .settings import Settings
from .terrain import ImportFailedError, ensure_listfile, resolve_adt_coords, resolve_wdt_fdid
from .world import LAYOUT, WORLD_SIZE_ADT, Placement, WorldRect, placement_of, validate_layout, world_cell

WMB_MAGIC = b"WMB2"
WMB_VERSION = 2
WMB_HEADER_STRUCT = Struct("<4sIII")
WMB_BATCH_STRUCT = Struct("<III")
WMB_VERTEX_STRIDE = 28
WMB_BATCH_FLAG_FOLIAGE = 0x80000000
BUILDING_TEX_MAX_SIZE = 512
BUILDING_TEX_WEBP_QUALITY = 80
BUILDING_TEX_ALPHA_WEBP_QUALITY = 85
DEFAULT_CLUSTER_CELL_YARDS = 1.0
FALLBACK_MATERIAL_RGB: tuple[int, int, int] = (152, 148, 140)
WMO_LIQUID_COLOR_LAVA: tuple[int, int, int] = (232, 92, 24)
WMO_LIQUID_COLOR_SLIME: tuple[int, int, int] = (76, 148, 52)
WMO_LIQUID_COLOR_WATER: tuple[int, int, int] = (44, 124, 158)
WMO_LAVA_LIQUID_TYPES: frozenset[int] = frozenset({3, 7, 11, 19, 1174, 1177, 1267, 1295})
WMO_SLIME_LIQUID_TYPES: frozenset[int] = frozenset(
    {4, 8, 12, 15, 20, 21, 1268, 1269, 1341, 1345, 1347, 1348, 1349}
)
CLUSTERING_MIN_TRIANGLES = 200
MIN_BUILDING_Z_YARDS = -10.0
MIN_M2_EXTENT_YARDS = 4.5
TERRAIN_EXAGGERATION_COMPENSATION = 0.55
MEGA_WMO_EXTENT_YARDS = 250.0

_WMB_VERTEX_DTYPE = np.dtype(
    [
        ("x", "<f4"),
        ("y", "<f4"),
        ("z", "<f4"),
        ("u", "<f4"),
        ("v", "<f4"),
        ("nx", "i1"),
        ("ny", "i1"),
        ("nz", "i1"),
        ("pad_n", "i1"),
        ("r", "u1"),
        ("g", "u1"),
        ("b", "u1"),
        ("pad_c", "u1"),
    ]
)


@dataclass(frozen=True, slots=True)
class BuildingsTileEntry:
    """Metadata for one baked `/tiles/3d/{wx}_{wy}.wmb` tile written to `index.json`.

    Attributes:
        wx: World ADT column in `[0, WORLD_SIZE_ADT)`.
        wy: World ADT row in `[0, WORLD_SIZE_ADT)`.
        file: Relative `.wmb` filename (`"{wx}_{wy}.wmb"`).
        triangles: Number of triangles stored in the tile.
        bytes: Total `.wmb` file byte length (`16 + batch_count * 12 + triangles * 3 * 28`).
    """

    wx: int
    wy: int
    file: str
    triangles: int
    bytes: int

    def to_json_dict(self) -> dict[str, int | str]:
        """Serialize this tile entry into a JSON-compatible dictionary.

        Returns:
            Dictionary matching the `/tiles/3d/index.json` `tiles[]` item schema.
        """
        return {
            "wx": self.wx,
            "wy": self.wy,
            "file": self.file,
            "triangles": self.triangles,
            "bytes": self.bytes,
        }


@dataclass
class BuildingsStats:
    """Counts and byte totals of one map buildings bake, logged in `buildings.summary`.

    Attributes:
        adt_entries: Non-empty MAID records in the map's WDT.
        excluded: ADTs skipped because they belong to `placement.excluded_adts`.
        without_obj0: Non-excluded ADTs whose MAID entry has no `_obj0.adt`.
        obj0_read: `_obj0.adt` files decoded successfully.
        modf_entries: Raw `MODF` placement entries seen across all `_obj0.adt` files.
        unique_wmos: Distinct `MODF` placements after deduplicating by `unique_id`.
        mddf_entries: Raw `MDDF` placement entries seen across all `_obj0.adt` files.
        unique_m2s: Distinct `MDDF` placements after deduplicating by `unique_id`.
        m2_skipped_small: M2 placements skipped due to empty/billboard geometry or extent `< MIN_M2_EXTENT_YARDS`.
        wmo_groups: WMO group meshes baked across placements.
        triangles_in: Raw triangles read from selected WMO groups and M2 skins before clustering.
        triangles_out: Simplified triangles emitted across all `.wmb` tiles.
        wmb_tiles_written: Number of `.wmb` files written for this map.
        total_bytes: Sum of `.wmb` byte sizes written for this map.
        textures_written: Number of building `.webp` textures exported to `3d/tex/` during this run.
        skipped: Unreadable `_obj0.adt` or missing WMO root records skipped with a warning.
        wmo_errors: Unreadable WMO roots or group files skipped with a warning.
        m2_errors: Unreadable or missing M2 or `.skin` files skipped with a warning.
        texture_errors: Unreadable or missing diffuse BLP textures that fell back to `FALLBACK_MATERIAL_RGB`.
    """

    adt_entries: int = 0
    excluded: int = 0
    without_obj0: int = 0
    obj0_read: int = 0
    modf_entries: int = 0
    unique_wmos: int = 0
    mddf_entries: int = 0
    unique_m2s: int = 0
    m2_skipped_small: int = 0
    wmo_groups: int = 0
    triangles_in: int = 0
    triangles_out: int = 0
    wmb_tiles_written: int = 0
    total_bytes: int = 0
    textures_written: int = 0
    skipped: int = 0
    wmo_errors: int = 0
    m2_errors: int = 0
    texture_errors: int = 0


@dataclass(frozen=True, slots=True)
class _CachedGroupMesh:
    """Simplified local-space WMO group triangles with UVs, texture FDIDs, fallback RGB colors, and optional liquid."""

    tri_positions: NDArray[np.float32]
    tri_uvs: NDArray[np.float32]
    tri_colors: NDArray[np.uint8]
    tri_texture_fdids: NDArray[np.uint32]
    raw_triangles: int
    liquid_tri_positions: NDArray[np.float32] | None = None
    liquid_rgb: tuple[int, int, int] | None = None


def wmo_liquid_rgb(liquid_type: int) -> tuple[int, int, int]:
    """Map a `LiquidType.db2` ID from `MOGP.liquid_type` to a flat vertex RGB color for `MLIQ` surfaces.

    Verified against Forever `1.60.1.71139` `LiquidType.db2` and city WMOs: Ironforge magma (`3`, `7`), Undercity slime
    (`4`, `20`), and Stormwind canals/fountains (`5`, `1344`). Unrecognized liquid IDs default to water blue.

    Args:
        liquid_type: `LiquidType.db2` identifier from `MOGP` header offset `52`.

    Returns:
        `(r, g, b)` tuple of 8-bit color channels.
    """
    if liquid_type in WMO_LAVA_LIQUID_TYPES:
        return WMO_LIQUID_COLOR_LAVA
    if liquid_type in WMO_SLIME_LIQUID_TYPES:
        return WMO_LIQUID_COLOR_SLIME
    return WMO_LIQUID_COLOR_WATER


@dataclass(frozen=True, slots=True)
class _CachedWmoAsset:
    """Cached simplified groups for one WMO root."""

    groups: tuple[_CachedGroupMesh, ...]


@dataclass(slots=True)
class _CachedM2Asset:
    """Cached simplified local-space M2 geometry with UVs, raw texture FDIDs, extent, and lazy BLP colors."""

    tri_positions: NDArray[np.float32]
    tri_uvs: NDArray[np.float32]
    raw_texture_fdids: NDArray[np.uint32]
    raw_triangles: int
    raw_extent: float
    alpha_texture_fdids: frozenset[int] = frozenset()
    path: str = ""
    tri_colors: NDArray[np.uint8] | None = None
    tri_texture_fdids: NDArray[np.uint32] | None = None


def compensate_vertical_height(
    z_yards: NDArray[np.float32],
    anchor_z: float,
    exaggeration: float = TERRAIN_EXAGGERATION_COMPENSATION,
) -> NDArray[np.float32]:
    """Scale vertex elevations above `anchor_z` by `1 / exaggeration` so structures render at 1:1 height.

    MapLibre's terrain exaggeration compresses all Z coordinates (`z * 0.55`). Applying `1 / exaggeration` only
    above `anchor_z` keeps building foundations and tree roots anchored in the DEM while restoring true 1:1
    vertical proportions above ground. Vertices at or below `anchor_z` are returned untouched.

    Args:
        z_yards: World vertex elevations in yards (`(N,)` `float32`).
        anchor_z: Ground/pivot elevation threshold in yards (already adjusted by `z_offset`).
        exaggeration: Terrain exaggeration factor (`> 0`). Defaults to `TERRAIN_EXAGGERATION_COMPENSATION`.

    Returns:
        Compensated elevation array of shape `(N,)` and dtype `float32`.

    Raises:
        ValueError: If `exaggeration <= 0`.
    """
    if exaggeration <= 0.0:
        raise ValueError(f"exaggeration must be positive, got {exaggeration}")

    z_arr = np.asarray(z_yards, dtype=np.float32)
    if len(z_arr) == 0:
        return z_arr.copy()

    anchor = np.float32(anchor_z)
    inv_exag = np.float32(1.0 / exaggeration)
    return np.where(z_arr > anchor, anchor + (z_arr - anchor) * inv_exag, z_arr).astype(np.float32)


def baked_structure_height(
    z_rel: NDArray[np.float32],
    pos_z: float,
    bounds_max_rel: float | None,
    is_mega: bool,
) -> NDArray[np.float32]:
    """Return the baked-frame height of structure vertices after the baseline subtraction.

    Non-mega placements rebase a basin (`pos_z < 0`) onto `0.0`, clamp to `MIN_BUILDING_Z_YARDS` and apply
    `compensate_vertical_height` above the anchor. Mega placements skip the compensation; they rebase only when
    `pos_z < 0` and `bounds_max_rel < 0`, then clamp. The TypeScript twin is `bakedStructureHeight` in
    `packages/engine/src/tiles/display-height.ts`.

    Args:
        z_rel: Vertex elevations minus the baseline, one-dimensional `float32` array.
        pos_z: Placement elevation minus the baseline.
        bounds_max_rel: MODF `bounds_max` elevation minus the baseline, or `None` for a placement without one (M2).
        is_mega: True for a mega-city WMO placement.

    Returns:
        Baked-frame heights, one-dimensional `float32` array of the same length.

    Raises:
        TypeError: If `z_rel` is not an array (`compensate_vertical_height` calls `len()` on it).
    """
    if not is_mega:
        if pos_z < 0.0:
            z_rel = z_rel + np.float32(-pos_z)
            anchor_z = 0.0
        else:
            anchor_z = pos_z
        z_adj = np.maximum(z_rel, np.float32(MIN_BUILDING_Z_YARDS))
        return compensate_vertical_height(z_adj, anchor_z)
    if bounds_max_rel is not None and pos_z < 0.0 and bounds_max_rel < 0.0:
        z_rel = z_rel + np.float32(-pos_z)
    return np.maximum(z_rel, np.float32(MIN_BUILDING_Z_YARDS))


def simplify_mesh_clustering(
    vertices: NDArray[np.float32],
    uvs: NDArray[np.float32],
    triangles: NDArray[np.uint32],
    material_ids: NDArray[np.uint8],
    cell_yards: float = DEFAULT_CLUSTER_CELL_YARDS,
) -> tuple[NDArray[np.float32], NDArray[np.float32], NDArray[np.uint8]]:
    """Simplify a triangle mesh via UV-preserving pure-NumPy grid vertex clustering.

    Quantizes vertex positions onto a cubic voxel grid of side `cell_yards`, averages all vertices sharing each grid
    cell into one representative vertex, remaps triangle indices, removes triangles that collapse to degenerate
    indices (`v0 == v1`, `v1 == v2`, or `v0 == v2`), and expands each surviving triangle's 3 corners using the
    clustered positions together with the original per-corner `MOTV` texture coordinates so UV tiling is never warped.

    Args:
        vertices: Local vertex coordinates of shape `(N, 3)` and dtype `float32`.
        uvs: Per-vertex texture coordinates of shape `(N, 2)` and dtype `float32`.
        triangles: Triangle vertex indices of shape `(M, 3)` and dtype `uint32`.
        material_ids: Per-triangle material indices of shape `(M,)` and dtype `uint8`.
        cell_yards: Voxel grid size in yards (`> 0`). Defaults to `DEFAULT_CLUSTER_CELL_YARDS`.

    Returns:
        Tuple `(tri_positions, tri_uvs, tri_materials)` with shapes `((K, 3, 3), (K, 3, 2), (K,))` and dtypes
        `(float32, float32, uint8)`.

    Raises:
        ValueError: If `cell_yards <= 0` or input array shapes are incompatible.
    """
    if cell_yards <= 0.0:
        raise ValueError(f"cell_yards must be positive, got {cell_yards}")

    verts = np.asarray(vertices, dtype=np.float32)
    uv_arr = np.asarray(uvs, dtype=np.float32)
    tris = np.asarray(triangles, dtype=np.uint32)
    mats = np.asarray(material_ids, dtype=np.uint8)

    if verts.ndim != 2 or verts.shape[1] != 3:
        raise ValueError(f"expected vertices shape (N, 3), got {verts.shape}")
    if uv_arr.ndim != 2 or uv_arr.shape != (len(verts), 2):
        raise ValueError(f"expected uvs shape ({len(verts)}, 2), got {uv_arr.shape}")
    if tris.ndim != 2 or tris.shape[1] != 3:
        raise ValueError(f"expected triangles shape (M, 3), got {tris.shape}")
    if mats.ndim != 1 or len(mats) != len(tris):
        raise ValueError(f"expected material_ids shape ({len(tris)},), got {mats.shape}")

    if len(verts) == 0 or len(tris) == 0:
        return (
            np.zeros((0, 3, 3), dtype=np.float32),
            np.zeros((0, 3, 2), dtype=np.float32),
            np.zeros(0, dtype=np.uint8),
        )

    quantized = np.round(verts.astype(np.float64) / float(cell_yards)).astype(np.int64)
    unique_cells, inverse = np.unique(quantized, axis=0, return_inverse=True)
    inverse_1d = inverse.reshape(-1)
    cell_count = len(unique_cells)

    sums = np.zeros((cell_count, 3), dtype=np.float64)
    np.add.at(sums, inverse_1d, verts.astype(np.float64))
    counts = np.bincount(inverse_1d, minlength=cell_count).astype(np.float64)
    simplified_verts = (sums / counts[:, None]).astype(np.float32)

    remapped = inverse_1d[tris].astype(np.uint32)
    keep = (remapped[:, 0] != remapped[:, 1]) & (remapped[:, 1] != remapped[:, 2]) & (remapped[:, 0] != remapped[:, 2])
    surviving_orig_tris = tris[keep]
    surviving_remapped = remapped[keep]

    return simplified_verts[surviving_remapped], uv_arr[surviving_orig_tris], mats[keep]


def compute_flat_face_normals(
    positions_yards: NDArray[np.float32],
    triangles: NDArray[np.uint32],
) -> NDArray[np.float32]:
    """Compute outward unit flat face normals in `wow:world` (`+x` East, `+y` South, `+z` Up).

    Transforms coordinates to right-handed `(x_yards, -y_yards, z_yards)` before computing `(v1 - v0) x (v2 - v0)` and
    maps `ny` back to `+y` South, matching WMO CCW winding and the `buildings-layer.ts` NW sunlight direction. Zero-area
    triangles default to `(0.0, 0.0, 1.0)`.

    Args:
        positions_yards: Vertex positions `(N, 3)` in yard coordinates `(x_east, y_south, z_up)`.
        triangles: Triangle vertex indices `(M, 3)` into `positions_yards`.

    Returns:
        Unit face normals of shape `(M, 3)` and dtype `float32`.

    Raises:
        ValueError: If `positions_yards` or `triangles` does not have shape `(_, 3)`.
    """
    pos = np.asarray(positions_yards, dtype=np.float64)
    tris = np.asarray(triangles, dtype=np.uint32)
    if pos.ndim != 2 or pos.shape[1] != 3:
        raise ValueError(f"expected positions_yards shape (N, 3), got {pos.shape}")
    if tris.ndim != 2 or tris.shape[1] != 3:
        raise ValueError(f"expected triangles shape (M, 3), got {tris.shape}")
    if len(tris) == 0:
        return np.zeros((0, 3), dtype=np.float32)

    rh_pos = np.column_stack((pos[:, 0], -pos[:, 1], pos[:, 2]))
    v0 = rh_pos[tris[:, 0]]
    v1 = rh_pos[tris[:, 1]]
    v2 = rh_pos[tris[:, 2]]
    cross = np.cross(v1 - v0, v2 - v0)
    cross[:, 1] = -cross[:, 1]

    lengths = np.linalg.norm(cross, axis=1, keepdims=True)
    normals = np.zeros_like(cross, dtype=np.float64)
    valid = (lengths[:, 0] > 1e-8) & np.isfinite(lengths[:, 0])
    normals[valid] = cross[valid] / lengths[valid]
    normals[~valid] = np.array([0.0, 0.0, 1.0], dtype=np.float64)
    return normals.astype(np.float32)


def encode_wmb(
    positions_norm_z: NDArray[np.float32],
    uvs: NDArray[np.float32],
    normals: NDArray[np.float32],
    colors_rgb: NDArray[np.uint8],
    triangle_texture_fdids: NDArray[np.uint32],
) -> bytes:
    """Pack unindexed triangle vertices into the batched binary `WMB2` tile format.

    Header layout (16 bytes LE): `magic="WMB2"` (`4s`), `version=2` (`uint32`), `vertex_count` (`uint32`),
    `batch_count` (`uint32`). Batch table (`batch_count * 12` bytes LE): `texture_fdid` (`uint32`, `0` = untextured
    color fallback), `first_vertex` (`uint32`), `vertex_count` (`uint32`, multiple of 3). Payload layout (28 bytes/vertex
    LE): `<f4 x_norm, <f4 y_norm, <f4 z_yards, <f4 u, <f4 v, i1 nx, i1 ny, i1 nz, i1 pad, u1 r, u1 g, u1 b, u1 pad`.

    Args:
        positions_norm_z: Vertex positions `(N, 3)` `float32` as `[x_norm, y_norm, z_yards]` (`N % 3 == 0`).
        uvs: Vertex texture coordinates `(N, 2)` `float32` (`u` horizontal, `v` vertical with top-left origin).
        normals: Vertex normals `(N, 3)` `float32`; normalized and quantized to signed `int8` `[-127, 127]`.
        colors_rgb: Vertex diffuse RGB colors `(N, 3)` `uint8`.
        triangle_texture_fdids: Per-triangle diffuse texture FileDataIDs `(N // 3,)` `uint32` (`0` = untextured).

    Returns:
        Complete `WMB2` binary payload ready to write to `{wx}_{wy}.wmb`.

    Raises:
        ValueError: If input arrays have incompatible shapes or `len(positions_norm_z)` is not a multiple of 3.
    """
    pos = np.asarray(positions_norm_z, dtype=np.float32)
    uv_arr = np.asarray(uvs, dtype=np.float32)
    nrm = np.asarray(normals, dtype=np.float64)
    col = np.asarray(colors_rgb, dtype=np.uint8)
    tri_fdids = np.asarray(triangle_texture_fdids, dtype=np.uint32)

    if pos.ndim != 2 or pos.shape[1] != 3:
        raise ValueError(f"expected positions_norm_z shape (N, 3), got {pos.shape}")
    if len(pos) % 3 != 0:
        raise ValueError(f"expected vertex count divisible by 3, got {len(pos)}")
    if uv_arr.shape != (len(pos), 2):
        raise ValueError(f"expected uvs shape ({len(pos)}, 2), got {uv_arr.shape}")
    if nrm.shape != pos.shape:
        raise ValueError(f"expected normals shape {pos.shape}, got {nrm.shape}")
    if col.shape != pos.shape:
        raise ValueError(f"expected colors_rgb shape {pos.shape}, got {col.shape}")
    tri_count = len(pos) // 3
    if tri_fdids.ndim != 1 or len(tri_fdids) != tri_count:
        raise ValueError(f"expected triangle_texture_fdids shape ({tri_count},), got {tri_fdids.shape}")

    vertex_count = len(pos)
    if vertex_count == 0:
        return WMB_HEADER_STRUCT.pack(WMB_MAGIC, WMB_VERSION, 0, 0)

    order = np.argsort(tri_fdids, kind="mergesort")
    sorted_fdids = tri_fdids[order]
    splits = np.flatnonzero(np.diff(sorted_fdids)) + 1
    starts = np.concatenate(([0], splits))
    ends = np.concatenate((splits, [tri_count]))

    vert_order = (order[:, None] * 3 + np.arange(3, dtype=np.intp)[None, :]).ravel()
    pos = pos[vert_order]
    uv_arr = uv_arr[vert_order]
    nrm = nrm[vert_order]
    col = col[vert_order]

    batch_count = len(starts)
    header = WMB_HEADER_STRUCT.pack(WMB_MAGIC, WMB_VERSION, vertex_count, batch_count)
    batch_table = bytearray(batch_count * WMB_BATCH_STRUCT.size)
    for idx, (start_tri, end_tri) in enumerate(zip(starts, ends, strict=True)):
        WMB_BATCH_STRUCT.pack_into(
            batch_table,
            idx * WMB_BATCH_STRUCT.size,
            int(sorted_fdids[start_tri]),
            int(start_tri) * 3,
            int(end_tri - start_tri) * 3,
        )

    lengths = np.linalg.norm(nrm, axis=1, keepdims=True)
    unit_nrm = np.zeros_like(nrm, dtype=np.float64)
    valid = (lengths[:, 0] > 1e-8) & np.isfinite(lengths[:, 0])
    unit_nrm[valid] = nrm[valid] / lengths[valid]
    unit_nrm[~valid] = np.array([0.0, 0.0, 1.0], dtype=np.float64)
    packed_nrm = np.clip(np.rint(unit_nrm * 127.0), -127.0, 127.0).astype(np.int8)

    payload = np.empty(vertex_count, dtype=_WMB_VERTEX_DTYPE)
    payload["x"] = pos[:, 0]
    payload["y"] = pos[:, 1]
    payload["z"] = pos[:, 2]
    payload["u"] = uv_arr[:, 0]
    payload["v"] = uv_arr[:, 1]
    payload["nx"] = packed_nrm[:, 0]
    payload["ny"] = packed_nrm[:, 1]
    payload["nz"] = packed_nrm[:, 2]
    payload["pad_n"] = 0
    payload["r"] = col[:, 0]
    payload["g"] = col[:, 1]
    payload["b"] = col[:, 2]
    payload["pad_c"] = 0

    return header + bytes(batch_table) + payload.tobytes()


def update_buildings_index(
    index_path: Path,
    new_tiles: Sequence[BuildingsTileEntry],
    *,
    replace_rect: WorldRect | None = None,
) -> list[dict[str, int | str]]:
    """Merge newly baked building tiles into `/tiles/3d/index.json` atomically.

    Preserves tiles belonging to other maps when `replace_rect` is given by keeping existing entries outside
    `replace_rect` (unless explicitly overwritten by `(wx, wy)` in `new_tiles`), sorting the merged entries by
    `(wx, wy)`, and writing via `.part` + `os.replace`.

    Args:
        index_path: Destination `index.json` file path.
        new_tiles: Newly written tiles for the current map.
        replace_rect: Optional inclusive world-ADT footprint of the map being updated; existing entries inside this
            rectangle are replaced by `new_tiles`.

    Returns:
        Sorted list of serialized tile dictionaries written to `index.json`.

    Raises:
        OSError: If reading an existing `index.json` or writing the updated file fails.
        ValueError: If an existing `index.json` is malformed JSON or lacks a valid `tiles` list.
    """
    by_coord: dict[tuple[int, int], dict[str, int | str]] = {}
    if index_path.is_file():
        raw = json.loads(index_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not isinstance(raw.get("tiles"), list):
            raise ValueError(f"Malformed existing buildings index at {index_path}")
        for entry in raw["tiles"]:
            if not isinstance(entry, dict):
                continue
            wx = entry.get("wx")
            wy = entry.get("wy")
            if not isinstance(wx, int) or not isinstance(wy, int):
                continue
            if replace_rect is not None and (
                replace_rect.min_x <= wx <= replace_rect.max_x and replace_rect.min_y <= wy <= replace_rect.max_y
            ):
                continue
            by_coord[(wx, wy)] = {
                "wx": wx,
                "wy": wy,
                "file": str(entry["file"]),
                "triangles": int(entry["triangles"]),
                "bytes": int(entry["bytes"]),
            }

    for tile in new_tiles:
        by_coord[(tile.wx, tile.wy)] = tile.to_json_dict()

    sorted_tiles = [by_coord[key] for key in sorted(by_coord)]
    index_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = index_path.with_name(index_path.name + ".part")
    tmp_path.write_text(
        json.dumps({"version": WMB_VERSION, "tiles": sorted_tiles}, separators=(",", ":")),
        encoding="utf-8",
    )
    os.replace(tmp_path, index_path)
    return sorted_tiles


def _load_buildings_listfile(path: Path, map_name: str) -> Listfile:
    """Load map ADTs plus `.wmo`, `.m2`, `.skin`, and `.blp` path entries from the cached community listfile.

    Args:
        path: Path to the cached `community-listfile.csv`.
        map_name: Internal map name (e.g. `azeroth`).

    Returns:
        Filtered `Listfile` covering the map directory, WMO/M2 assets, and BLP textures.
    """
    map_prefix = f"world/maps/{map_name}/"
    with telemetry.step("listfile.load", prefix=map_prefix) as span:
        listfile = Listfile.load(
            path,
            path_filter=lambda lowered: (
                lowered.startswith(map_prefix)
                or lowered.endswith(".wmo")
                or lowered.endswith(".m2")
                or lowered.endswith(".skin")
                or lowered.endswith(".blp")
            ),
        )
        span.set_attribute("entries", len(listfile))
        telemetry.log(logging.INFO, "listfile.loaded", entries=len(listfile))
    return listfile


def _scan_map_objects(
    storage: CascStorage,
    listfile: Listfile,
    map_id: int,
    map_name: str,
    placement: Placement,
    stats: BuildingsStats,
) -> tuple[dict[int, ModfEntry], dict[int, MddfEntry]]:
    """Scan all non-excluded `_obj0.adt` files for a map and deduplicate `MODF` and `MDDF` placements by `unique_id`.

    Args:
        storage: Open CASC storage of the client.
        listfile: Loaded listfile for the map.
        map_id: Numeric map id.
        map_name: Internal map directory name.
        placement: Map placement on the shared world grid.
        stats: Run counters updated in place.

    Returns:
        Tuple `(wmo_by_uid, m2_by_uid)` mapping `unique_id` to its first observed `ModfEntry` and `MddfEntry`.

    Raises:
        MissingFileError: If the map WDT is absent from the listfile and `KNOWN_WDT_FDIDS`.
        FormatError: If the WDT lacks a valid `MAID` chunk.
        LayoutError: If a non-excluded ADT falls outside `placement.footprint`.
    """
    wdt_path = f"world/maps/{map_name}/{map_name}.wdt"
    resolved_wdt_fdid = resolve_wdt_fdid(map_id, map_name, listfile)
    with telemetry.step("wdt.read", path=wdt_path, file_data_id=resolved_wdt_fdid):
        records = parse_maid(storage.read_fdid(resolved_wdt_fdid))

    adt_pattern = re.compile(rf"^world/maps/{re.escape(map_name)}/{re.escape(map_name)}_(\d+)_(\d+)\.adt$")
    root_names = listfile.paths_of(record.root_adt for record in records if record is not None and record.root_adt)

    obj0_adts: list[tuple[int, int, int]] = []
    for index, record in enumerate(records):
        if record is None:
            continue
        stats.adt_entries += 1
        x, y = resolve_adt_coords(index, record.root_adt, root_names, adt_pattern)
        if (x, y) in placement.excluded_adts:
            stats.excluded += 1
            continue
        if not record.obj0_adt:
            stats.without_obj0 += 1
            continue
        world_cell(placement, x, y)
        obj0_adts.append((x, y, record.obj0_adt))

    if stats.excluded:
        telemetry.log(logging.INFO, "adt.excluded", map_id=map_id, count=stats.excluded)

    wmo_by_uid: dict[int, ModfEntry] = {}
    m2_by_uid: dict[int, MddfEntry] = {}
    with telemetry.step("buildings.scan_objects", obj0_adts=len(obj0_adts)) as span:
        for x, y, obj0_fdid in obj0_adts:
            try:
                obj0_bytes = storage.read_fdid(obj0_fdid)
                modf_entries = parse_obj0_modf(obj0_bytes)
                mddf_entries = parse_obj0_mddf(obj0_bytes)
            except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
                stats.skipped += 1
                telemetry.log(
                    logging.WARNING,
                    "buildings.obj0_unreadable",
                    x=x,
                    y=y,
                    file_data_id=obj0_fdid,
                    reason=type(exc).__name__,
                    message=str(exc),
                )
                continue

            stats.obj0_read += 1
            stats.modf_entries += len(modf_entries)
            for modf_entry in modf_entries:
                if modf_entry.unique_id not in wmo_by_uid:
                    wmo_by_uid[modf_entry.unique_id] = modf_entry

            stats.mddf_entries += len(mddf_entries)
            for mddf_entry in mddf_entries:
                if mddf_entry.unique_id not in m2_by_uid:
                    m2_by_uid[mddf_entry.unique_id] = mddf_entry

        stats.unique_wmos = len(wmo_by_uid)
        stats.unique_m2s = len(m2_by_uid)
        span.set_attribute("unique_wmos", stats.unique_wmos)
        span.set_attribute("unique_m2s", stats.unique_m2s)

    return wmo_by_uid, m2_by_uid


def _scan_map_modf(
    storage: CascStorage,
    listfile: Listfile,
    map_id: int,
    map_name: str,
    placement: Placement,
    stats: BuildingsStats,
) -> dict[int, ModfEntry]:
    """Scan all non-excluded `_obj0.adt` files for a map and deduplicate `MODF` placements by `unique_id`.

    Args:
        storage: Open CASC storage of the client.
        listfile: Loaded listfile for the map.
        map_id: Numeric map id.
        map_name: Internal map directory name.
        placement: Map placement on the shared world grid.
        stats: Run counters updated in place.

    Returns:
        Dictionary mapping `unique_id` to its first observed `ModfEntry`.

    Raises:
        MissingFileError: If the map WDT is absent from the listfile and `KNOWN_WDT_FDIDS`.
        FormatError: If the WDT lacks a valid `MAID` chunk.
        LayoutError: If a non-excluded ADT falls outside `placement.footprint`.
    """
    wmo_by_uid, _ = _scan_map_objects(storage, listfile, map_id, map_name, placement, stats)
    return wmo_by_uid


def _export_building_texture(
    image: Image.Image,
    tex_dir: Path,
    tex_fdid: int,
    exported_textures: set[int],
    preserve_alpha: bool = False,
) -> bool:
    """Export one decoded BLP image as a compact WebP texture under `3d/tex/{fdid}.webp`.

    When `preserve_alpha` is False (opaque WMO/M2 surfaces), converts to `"RGB"` (dropping WoW specular alpha whose
    `alpha == 0` lossy WebP zeroes to black), saves with `quality=BUILDING_TEX_WEBP_QUALITY`, and overwrites existing
    files on disk when `existing.mode == "RGBA"` or `max(existing.size) < target_max`.

    When `preserve_alpha` is True (M2 foliage/fence materials with `blending_mode >= 1`), converts to `"RGBA"`, resizes
    with `LANCZOS` if larger than `BUILDING_TEX_MAX_SIZE`, saves with `quality=BUILDING_TEX_ALPHA_WEBP_QUALITY` and
    `exact=True` so transparent RGB values are preserved without dark halos, and overwrites existing files on disk when
    `existing.mode != "RGBA"` or `max(existing.size) < target_max`.

    Args:
        image: Decoded Pillow image from `decode_blp`.
        tex_dir: Destination `3d/tex` directory path.
        tex_fdid: BLP FileDataID used as the output stem.
        exported_textures: Mutable set of FileDataIDs already exported or verified on disk in this run.
        preserve_alpha: True to preserve alpha transparency as `"RGBA"` WebP (`exact=True`); False for opaque `"RGB"`.

    Returns:
        True when a `.webp` file was written to disk, False when skipped.
    """
    if tex_fdid in exported_textures:
        return False
    dest = tex_dir / f"{tex_fdid}.webp"
    src_width, src_height = image.size
    target_max = min(BUILDING_TEX_MAX_SIZE, max(src_width, src_height))
    desired_mode = "RGBA" if preserve_alpha else "RGB"
    if dest.is_file():
        try:
            with Image.open(dest) as existing:
                existing_max = max(existing.size)
                existing_mode = existing.mode
        except OSError as exc:
            telemetry.log(
                logging.WARNING,
                "buildings.texture_existing_unreadable",
                file_data_id=tex_fdid,
                path=str(dest),
                reason=type(exc).__name__,
                message=str(exc),
            )
            existing_max = 0
            existing_mode = ""
        if existing_mode == desired_mode and existing_max >= target_max:
            exported_textures.add(tex_fdid)
            return False

    export_img = image.convert(desired_mode)
    width, height = export_img.size
    max_dim = max(width, height)
    if max_dim > BUILDING_TEX_MAX_SIZE:
        scale = BUILDING_TEX_MAX_SIZE / float(max_dim)
        new_w = max(1, round(width * scale))
        new_h = max(1, round(height * scale))
        export_img = export_img.resize((new_w, new_h), Image.Resampling.LANCZOS)

    tex_dir.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    if preserve_alpha:
        export_img.save(tmp, format="WEBP", quality=BUILDING_TEX_ALPHA_WEBP_QUALITY, exact=True)
    else:
        export_img.save(tmp, format="WEBP", quality=BUILDING_TEX_WEBP_QUALITY)
    os.replace(tmp, dest)
    exported_textures.add(tex_fdid)
    return True


def _resolve_texture_fdids(
    storage: CascStorage,
    fdids: Sequence[int],
    material_cache: dict[int, tuple[tuple[int, int, int], int]],
    tex_dir: Path | None,
    exported_textures: set[int],
    stats: BuildingsStats,
    *,
    alpha_fdids: frozenset[int] = frozenset(),
    exported_alpha_textures: set[int] | None = None,
) -> None:
    """Decode, average-color-cache, and export WebP textures for any uncached or alpha-upgradeable BLP FileDataIDs.

    Args:
        storage: Open CASC storage of the client.
        fdids: BLP texture FileDataIDs to ensure are populated in `material_cache`.
        material_cache: In-memory cache mapping BLP FileDataIDs to `((r, g, b), effective_texture_fdid)` pairs.
        tex_dir: Optional output directory (`tiles_dir / "3d" / "tex"`) for WebP texture export.
        exported_textures: Mutable set tracking texture FileDataIDs already exported or present on disk.
        stats: Run counters updated in place on texture exports and warnings.
        alpha_fdids: Texture FileDataIDs whose M2 batch uses `blending_mode >= 1` and must be exported as `"RGBA"`.
        exported_alpha_textures: Optional mutable set tracking texture FileDataIDs already exported as `"RGBA"` in
            this run so an earlier opaque export can still be upgraded to `"RGBA"`.
    """
    alpha_done = exported_alpha_textures if exported_alpha_textures is not None else set()
    missing_fdids = [
        fdid
        for fdid in dict.fromkeys(fdids)
        if fdid > 0
        and (
            fdid not in material_cache
            or (tex_dir is not None and fdid in alpha_fdids and fdid not in alpha_done)
        )
    ]
    if not missing_fdids:
        return

    local_ekeys = storage.locate_local_fdids(missing_fdids)
    for tex_fdid in missing_fdids:
        ekey = local_ekeys.get(tex_fdid)
        if ekey is None:
            if tex_fdid not in material_cache:
                stats.texture_errors += 1
                material_cache[tex_fdid] = (FALLBACK_MATERIAL_RGB, 0)
                telemetry.log(logging.WARNING, "buildings.texture_missing", file_data_id=tex_fdid)
            continue
        try:
            blp_bytes = storage.read_ekey(ekey)
            image = decode_blp(blp_bytes)
            if tex_fdid not in material_cache:
                rgba = np.asarray(image, dtype=np.uint8)
                opaque = rgba[..., 3] > 16
                pixels = rgba[opaque, :3] if np.any(opaque) else rgba.reshape(-1, 4)[:, :3]
                if len(pixels) == 0:
                    rgb = FALLBACK_MATERIAL_RGB
                else:
                    mean_rgb = np.rint(pixels.mean(axis=0)).clip(0, 255).astype(np.uint8)
                    rgb = (int(mean_rgb[0]), int(mean_rgb[1]), int(mean_rgb[2]))
                material_cache[tex_fdid] = (rgb, tex_fdid)
            preserve_alpha = tex_fdid in alpha_fdids
            if preserve_alpha:
                exported_textures.discard(tex_fdid)
            if tex_dir is not None and _export_building_texture(
                image,
                tex_dir,
                tex_fdid,
                exported_textures,
                preserve_alpha=preserve_alpha,
            ):
                stats.textures_written += 1
            if preserve_alpha:
                alpha_done.add(tex_fdid)
        except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
            if tex_fdid not in material_cache:
                stats.texture_errors += 1
                material_cache[tex_fdid] = (FALLBACK_MATERIAL_RGB, 0)
            telemetry.log(
                logging.WARNING,
                "buildings.texture_unreadable",
                file_data_id=tex_fdid,
                reason=type(exc).__name__,
                message=str(exc),
            )


def _resolve_materials(
    storage: CascStorage,
    listfile: Listfile,
    root: WmoRoot,
    material_cache: dict[int, tuple[tuple[int, int, int], int]],
    tex_dir: Path | None,
    exported_textures: set[int],
    stats: BuildingsStats,
) -> list[tuple[tuple[int, int, int], int]]:
    """Resolve and cache average RGB colors and export compact WebP textures for every material in a `WmoRoot`.

    Args:
        storage: Open CASC storage of the client.
        listfile: Loaded listfile for resolving legacy `MOTX` paths when needed.
        root: Parsed `WmoRoot` metadata.
        material_cache: In-memory cache mapping BLP FileDataIDs to `((r, g, b), effective_texture_fdid)` pairs.
        tex_dir: Optional output directory (`tiles_dir / "3d" / "tex"`) for WebP texture export.
        exported_textures: Mutable set tracking texture FileDataIDs already exported or present on disk.
        stats: Run counters updated in place on texture exports and warnings.

    Returns:
        List of `((r, g, b), effective_texture_fdid)` tuples indexed by material ID (`0` when untextured/missing).
    """
    resolved_fdids: list[int | None] = []
    for material in root.materials:
        tex_fdid: int | None = None
        if material.texture_1_name is not None:
            tex_fdid = listfile.fdid_of(material.texture_1_name)
        elif material.texture_1:
            tex_fdid = material.texture_1
        resolved_fdids.append(tex_fdid)

    _resolve_texture_fdids(
        storage,
        [fdid for fdid in resolved_fdids if fdid is not None and fdid > 0],
        material_cache,
        tex_dir,
        exported_textures,
        stats,
    )

    return [
        material_cache.get(tex_fdid, (FALLBACK_MATERIAL_RGB, 0))
        if (tex_fdid is not None and tex_fdid > 0)
        else (FALLBACK_MATERIAL_RGB, 0)
        for tex_fdid in resolved_fdids
    ]


def _select_group_indices(root: WmoRoot) -> list[int]:
    """Select all WMO group indices for baking.

    Includes all groups regardless of `EXTERIOR` (`0x0008`) / `EXTERIOR_LIT` (`0x0040`) flags because Blizzard tags
    major outdoor city districts and facades (e.g. Stormwind Canals/Trade District/Mage Quarter/Old Town, Ironforge,
    Dalaran, Stratholme, Booty Bay, Blackrock) as `0x2000` without exterior flags, and the depth buffer naturally
    occludes closed interiors underneath roofs and terrain.

    Args:
        root: Parsed `WmoRoot` metadata.

    Returns:
        Ordered list of zero-based group indices to bake.
    """
    if not root.groups:
        return list(range(root.num_groups))
    return list(range(len(root.groups)))


def _select_group_fdid(
    root: WmoRoot,
    group_index: int,
    root_name_path: str | None,
    listfile: Listfile,
) -> tuple[int | None, bool]:
    """Pick the best available group FileDataID (preferring LOD1/LOD2, falling back to LOD0).

    Args:
        root: Parsed `WmoRoot` metadata.
        group_index: Zero-based group index.
        root_name_path: Optional legacy WMO client path from `MWMO`.
        listfile: Listfile used only for legacy `MWMO` group path fallback when `GFID` is empty.

    Returns:
        Tuple `(group_fdid, is_lod0)` where `is_lod0` is True when full-detail LOD0 geometry was selected.
    """
    if root.num_groups > 0 and root.group_fdids:
        lod_count = len(root.group_fdids) // root.num_groups
        for lod in (1, 2):
            if lod < lod_count:
                candidate = root.group_fdids[lod * root.num_groups + group_index]
                if candidate != 0:
                    return candidate, False
        lod0 = root.group_fdid(group_index, preferred_lod=0)
        return lod0, True

    if root_name_path is not None:
        stem = root_name_path[:-4] if root_name_path.lower().endswith(".wmo") else root_name_path
        return listfile.fdid_of(f"{stem}_{group_index:03d}.wmo"), True
    return None, True


def _load_wmo_asset(
    storage: CascStorage,
    listfile: Listfile,
    entry: ModfEntry,
    wmo_cache: dict[int, _CachedWmoAsset | None],
    material_cache: dict[int, tuple[tuple[int, int, int], int]],
    tex_dir: Path | None,
    exported_textures: set[int],
    stats: BuildingsStats,
) -> _CachedWmoAsset | None:
    """Resolve, parse, simplify, and cache group meshes for one WMO root.

    Args:
        storage: Open CASC storage of the client.
        listfile: Loaded listfile.
        entry: `MODF` placement record identifying the WMO root.
        wmo_cache: In-memory cache keyed by WMO root FileDataID.
        material_cache: Shared BLP FileDataID -> `((r, g, b), effective_texture_fdid)` cache.
        tex_dir: Optional output directory (`tiles_dir / "3d" / "tex"`) for WebP texture export.
        exported_textures: Mutable set tracking texture FileDataIDs already exported or present on disk.
        stats: Run counters updated in place on WMO or texture warnings.

    Returns:
        Cached `_CachedWmoAsset`, or `None` when the WMO root is missing or unreadable.
    """
    root_fdid = entry.file_data_id
    if root_fdid is None and entry.name_path is not None:
        root_fdid = listfile.fdid_of(entry.name_path)
    if root_fdid is None or root_fdid == 0:
        stats.skipped += 1
        telemetry.log(
            logging.WARNING,
            "buildings.wmo_unresolved",
            unique_id=entry.unique_id,
            name_path=entry.name_path,
        )
        return None

    if root_fdid in wmo_cache:
        return wmo_cache[root_fdid]

    try:
        root_bytes = storage.read_fdid(root_fdid)
        root = parse_wmo_root(root_bytes)
    except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
        stats.wmo_errors += 1
        telemetry.log(
            logging.WARNING,
            "buildings.wmo_root_unreadable",
            file_data_id=root_fdid,
            reason=type(exc).__name__,
            message=str(exc),
        )
        wmo_cache[root_fdid] = None
        return None

    mat_palette = _resolve_materials(storage, listfile, root, material_cache, tex_dir, exported_textures, stats)
    cached_groups: list[_CachedGroupMesh] = []

    for group_idx in _select_group_indices(root):
        group_fdid, is_lod0 = _select_group_fdid(root, group_idx, entry.name_path, listfile)
        if group_fdid is None or group_fdid == 0:
            continue
        try:
            group_bytes = storage.read_fdid(group_fdid)
            mesh = parse_wmo_group(group_bytes)
        except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
            stats.wmo_errors += 1
            telemetry.log(
                logging.WARNING,
                "buildings.wmo_group_unreadable",
                root_fdid=root_fdid,
                group_index=group_idx,
                group_fdid=group_fdid,
                reason=type(exc).__name__,
                message=str(exc),
            )
            continue

        liquid_mesh = mesh.liquid
        if not is_lod0 and liquid_mesh is None:
            lod0_fdid = root.group_fdid(group_idx, preferred_lod=0)
            if lod0_fdid is not None and lod0_fdid != 0 and lod0_fdid != group_fdid:
                try:
                    liquid_mesh = parse_wmo_group(storage.read_fdid(lod0_fdid)).liquid
                except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
                    stats.wmo_errors += 1
                    telemetry.log(
                        logging.WARNING,
                        "buildings.wmo_group_liquid_unreadable",
                        root_fdid=root_fdid,
                        group_index=group_idx,
                        group_fdid=lod0_fdid,
                        reason=type(exc).__name__,
                        message=str(exc),
                    )

        raw_tris = len(mesh.triangles)
        if raw_tris > 0 and len(mesh.vertices) > 0:
            if is_lod0 and raw_tris > CLUSTERING_MIN_TRIANGLES:
                tri_positions, tri_uvs, tri_materials = simplify_mesh_clustering(
                    mesh.vertices,
                    mesh.uvs,
                    mesh.triangles,
                    mesh.material_ids,
                    cell_yards=DEFAULT_CLUSTER_CELL_YARDS,
                )
            else:
                tri_positions = mesh.vertices[mesh.triangles]
                tri_uvs = mesh.uvs[mesh.triangles]
                tri_materials = mesh.material_ids
        else:
            tri_positions = np.zeros((0, 3, 3), dtype=np.float32)
            tri_uvs = np.zeros((0, 3, 2), dtype=np.float32)
            tri_materials = np.zeros(0, dtype=np.uint8)

        liquid_tri_positions: NDArray[np.float32] | None = None
        liquid_rgb: tuple[int, int, int] | None = None
        liquid_tri_count = 0
        if liquid_mesh is not None and len(liquid_mesh.triangles) > 0 and len(liquid_mesh.vertices) > 0:
            liquid_tri_positions = liquid_mesh.vertices[liquid_mesh.triangles]
            liquid_rgb = wmo_liquid_rgb(liquid_mesh.liquid_type)
            liquid_tri_count = len(liquid_tri_positions)

        if len(tri_positions) == 0 and liquid_tri_positions is None:
            continue

        tri_colors = np.empty((len(tri_materials), 3), dtype=np.uint8)
        tri_texture_fdids = np.zeros(len(tri_materials), dtype=np.uint32)
        palette_len = len(mat_palette)
        if len(tri_materials) > 0:
            if palette_len > 0:
                palette_rgb = np.asarray([rgb for rgb, _ in mat_palette], dtype=np.uint8)
                palette_fdids = np.asarray([fdid for _, fdid in mat_palette], dtype=np.uint32)
                in_bounds = tri_materials < palette_len
                tri_colors[in_bounds] = palette_rgb[tri_materials[in_bounds]]
                tri_colors[~in_bounds] = np.asarray(FALLBACK_MATERIAL_RGB, dtype=np.uint8)
                tri_texture_fdids[in_bounds] = palette_fdids[tri_materials[in_bounds]]
            else:
                tri_colors[:] = np.asarray(FALLBACK_MATERIAL_RGB, dtype=np.uint8)

        cached_groups.append(
            _CachedGroupMesh(
                tri_positions=tri_positions,
                tri_uvs=tri_uvs,
                tri_colors=tri_colors,
                tri_texture_fdids=tri_texture_fdids,
                raw_triangles=raw_tris + liquid_tri_count,
                liquid_tri_positions=liquid_tri_positions,
                liquid_rgb=liquid_rgb,
            )
        )

    asset = _CachedWmoAsset(groups=tuple(cached_groups))
    wmo_cache[root_fdid] = asset
    return asset


def _is_mega_wmo(entry: ModfEntry) -> bool:
    """Return True when a WMO placement's horizontal AABB footprint meets or exceeds `MEGA_WMO_EXTENT_YARDS`.

    Mega-city WMOs (e.g. Stormwind, Ironforge, Orgrimmar) stay unboosted so multi-elevation city districts and canals
    remain flush on terrain slopes.

    Args:
        entry: `MODF` placement record providing world-space `bounds_min`/`bounds_max` (`(x_east, z_up, y_south)`).

    Returns:
        True when `max(dx, dz) >= MEGA_WMO_EXTENT_YARDS`.
    """
    dx = entry.bounds_max[0] - entry.bounds_min[0]
    dz = entry.bounds_max[2] - entry.bounds_min[2]
    return max(dx, dz) >= MEGA_WMO_EXTENT_YARDS


def _empty_m2_asset() -> _CachedM2Asset:
    """Build a sentinel `_CachedM2Asset` representing an empty, non-mesh, or `< 4`-triangle billboard M2.

    Returns:
        Empty `_CachedM2Asset` with `raw_extent = 0.0` so placements count under `m2_skipped_small`.
    """
    return _CachedM2Asset(
        tri_positions=np.zeros((0, 3, 3), dtype=np.float32),
        tri_uvs=np.zeros((0, 3, 2), dtype=np.float32),
        raw_texture_fdids=np.zeros(0, dtype=np.uint32),
        raw_triangles=0,
        raw_extent=0.0,
        tri_colors=np.zeros((0, 3), dtype=np.uint8),
        tri_texture_fdids=np.zeros(0, dtype=np.uint32),
    )


def _simplify_m2_triangles(
    m2: M2Header,
    skin: M2SkinMesh,
) -> tuple[NDArray[np.float32], NDArray[np.float32], NDArray[np.uint32]]:
    """Simplify high-poly M2 skin meshes (`> CLUSTERING_MIN_TRIANGLES`) while preserving UVs and texture FDIDs.

    Args:
        m2: Parsed `M2Header` providing local `vertices` and `uvs`.
        skin: Parsed `M2SkinMesh` providing triangles and per-triangle diffuse texture FileDataIDs.

    Returns:
        Tuple `(tri_positions, tri_uvs, raw_texture_fdids)` with shapes `((K, 3, 3), (K, 3, 2), (K,))`.
    """
    if len(skin.triangles) > CLUSTERING_MIN_TRIANGLES:
        unique_fdids, inverse = np.unique(skin.triangle_texture_fdids, return_inverse=True)
        if len(unique_fdids) <= 256:
            tri_pos, tri_uvs, tri_mats = simplify_mesh_clustering(
                m2.vertices,
                m2.uvs,
                skin.triangles,
                inverse.astype(np.uint8),
                cell_yards=DEFAULT_CLUSTER_CELL_YARDS,
            )
            return tri_pos, tri_uvs, unique_fdids[tri_mats].astype(np.uint32)

    return (
        m2.vertices[skin.triangles],
        m2.uvs[skin.triangles],
        skin.triangle_texture_fdids,
    )


def _load_m2_asset(
    storage: CascStorage,
    listfile: Listfile,
    entry: MddfEntry,
    m2_cache: dict[int, _CachedM2Asset | None],
    stats: BuildingsStats,
) -> _CachedM2Asset | None:
    """Resolve, parse, select lowest-poly valid LOD skin, simplify, and cache one M2 asset.

    Prefers the lowest-poly LOD skin (`skin_fdids[-1]` when `len(skin_fdids) > 1`), falling back to `skin_fdids[0]`
    if the LOD skin is unreadable, fails `boneCountMax` vertex-base validation, or is empty. Skips `nVertices == 0`
    models and `< 4`-triangle billboards as `raw_extent = 0.0`, and computes `raw_extent` from referenced vertices only.

    Args:
        storage: Open CASC storage of the client.
        listfile: Loaded listfile for legacy `MMDX` path fallback.
        entry: `MDDF` placement record identifying the M2 model.
        m2_cache: In-memory cache keyed by M2 FileDataID.
        stats: Run counters updated in place on M2 or skin warnings.

    Returns:
        Cached `_CachedM2Asset`, or `None` when the M2 or all candidate skins are missing/unreadable.
    """
    m2_fdid = entry.file_data_id
    if m2_fdid is None and entry.name_path is not None:
        m2_fdid = listfile.fdid_of(entry.name_path)
    if m2_fdid is None or m2_fdid == 0:
        stats.m2_errors += 1
        telemetry.log(
            logging.WARNING,
            "buildings.m2_unresolved",
            unique_id=entry.unique_id,
            name_path=entry.name_path,
        )
        return None

    if m2_fdid in m2_cache:
        return m2_cache[m2_fdid]

    try:
        m2_bytes = storage.read_fdid(m2_fdid)
        m2 = parse_m2(m2_bytes)
    except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
        stats.m2_errors += 1
        telemetry.log(
            logging.WARNING,
            "buildings.m2_unreadable",
            file_data_id=m2_fdid,
            reason=type(exc).__name__,
            message=str(exc),
        )
        m2_cache[m2_fdid] = None
        return None

    if len(m2.vertices) == 0:
        empty_asset = _empty_m2_asset()
        m2_cache[m2_fdid] = empty_asset
        return empty_asset

    candidates: list[tuple[int, bool]] = []
    if len(m2.skin_fdids) > 1:
        for idx in range(len(m2.skin_fdids) - 1, 0, -1):
            if m2.skin_fdids[idx] != 0:
                candidates.append((m2.skin_fdids[idx], True))
                break
    if m2.skin_fdids and m2.skin_fdids[0] != 0:
        candidates.append((m2.skin_fdids[0], False))
    elif not m2.skin_fdids and entry.name_path is not None:
        stem = entry.name_path[:-3] if entry.name_path.lower().endswith(".m2") else entry.name_path
        legacy_skin_fdid = listfile.fdid_of(f"{stem}00.skin")
        if legacy_skin_fdid is not None and legacy_skin_fdid != 0:
            candidates.append((legacy_skin_fdid, False))

    if not candidates:
        empty_asset = _empty_m2_asset()
        m2_cache[m2_fdid] = empty_asset
        return empty_asset

    selected_skin: M2SkinMesh | None = None
    had_read_error = False
    for skin_fdid, is_lod_skin in candidates:
        try:
            skin_bytes = storage.read_fdid(skin_fdid)
            skin_mesh = parse_skin(skin_bytes, m2, is_lod_skin=is_lod_skin)
        except (EncryptedBlockError, FormatError, MissingFileError, UnsupportedBlockError) as exc:
            had_read_error = True
            telemetry.log(
                logging.WARNING,
                "buildings.m2_skin_unreadable",
                m2_fdid=m2_fdid,
                skin_fdid=skin_fdid,
                is_lod_skin=is_lod_skin,
                reason=type(exc).__name__,
                message=str(exc),
            )
            continue
        if len(skin_mesh.triangles) == 0:
            continue
        selected_skin = skin_mesh
        break

    if selected_skin is None:
        if had_read_error:
            stats.m2_errors += 1
            m2_cache[m2_fdid] = None
            return None
        empty_asset = _empty_m2_asset()
        m2_cache[m2_fdid] = empty_asset
        return empty_asset

    raw_tris = len(selected_skin.triangles)
    if raw_tris < 4:
        empty_asset = _empty_m2_asset()
        m2_cache[m2_fdid] = empty_asset
        return empty_asset

    ref_indices = np.unique(selected_skin.triangles)
    ref_verts = m2.vertices[ref_indices]
    extents = ref_verts.max(axis=0) - ref_verts.min(axis=0)
    raw_extent = float(extents.max())

    tri_positions, tri_uvs, raw_texture_fdids = _simplify_m2_triangles(m2, selected_skin)
    asset = _CachedM2Asset(
        tri_positions=tri_positions,
        tri_uvs=tri_uvs,
        raw_texture_fdids=raw_texture_fdids,
        raw_triangles=raw_tris,
        raw_extent=raw_extent,
        alpha_texture_fdids=selected_skin.alpha_texture_fdids,
        path=entry.name_path or "",
    )
    m2_cache[m2_fdid] = asset
    return asset


def _ensure_m2_textures_resolved(
    storage: CascStorage,
    asset: _CachedM2Asset,
    material_cache: dict[int, tuple[tuple[int, int, int], int]],
    tex_dir: Path | None,
    exported_textures: set[int],
    stats: BuildingsStats,
    *,
    exported_alpha_textures: set[int] | None = None,
) -> None:
    """Resolve and cache BLP average colors and WebP textures for an M2 asset on first passing placement.

    Args:
        storage: Open CASC storage of the client.
        asset: Cached `_CachedM2Asset` whose `tri_colors` and `tri_texture_fdids` are populated in place.
        material_cache: Shared BLP FileDataID -> `((r, g, b), effective_texture_fdid)` cache.
        tex_dir: Optional output directory (`tiles_dir / "3d" / "tex"`) for WebP texture export.
        exported_textures: Mutable set tracking texture FileDataIDs already exported or present on disk.
        stats: Run counters updated in place on texture exports and warnings.
        exported_alpha_textures: Optional mutable set tracking texture FileDataIDs already exported as `"RGBA"` in
            this run.
    """
    if asset.tri_colors is not None and asset.tri_texture_fdids is not None:
        return

    raw_fdids = asset.raw_texture_fdids
    nonzero_fdids = [int(fdid) for fdid in np.unique(raw_fdids) if fdid > 0]
    _resolve_texture_fdids(
        storage,
        nonzero_fdids,
        material_cache,
        tex_dir,
        exported_textures,
        stats,
        alpha_fdids=asset.alpha_texture_fdids,
        exported_alpha_textures=exported_alpha_textures,
    )

    tri_count = len(raw_fdids)
    tri_colors = np.empty((tri_count, 3), dtype=np.uint8)
    tri_colors[:] = np.asarray(FALLBACK_MATERIAL_RGB, dtype=np.uint8)
    effective_fdids = np.zeros(tri_count, dtype=np.uint32)

    for fdid_val in nonzero_fdids:
        rgb, eff_fdid = material_cache.get(fdid_val, (FALLBACK_MATERIAL_RGB, 0))
        mask = raw_fdids == fdid_val
        tri_colors[mask] = np.asarray(rgb, dtype=np.uint8)
        effective_fdids[mask] = np.uint32(eff_fdid)

    asset.tri_colors = tri_colors
    asset.tri_texture_fdids = effective_fdids


_TileBucketChunk = tuple[
    NDArray[np.float32],
    NDArray[np.float32],
    NDArray[np.float32],
    NDArray[np.uint8],
    NDArray[np.uint32],
]


def _append_triangles_to_buckets(
    entry: ModfEntry | MddfEntry,
    tri_positions: NDArray[np.float32],
    tri_uvs: NDArray[np.float32],
    tri_colors: NDArray[np.uint8],
    tri_texture_fdids: NDArray[np.uint32],
    *,
    world_x_off: float,
    world_y_off: float,
    world_extent: float,
    z_offset: float,
    buckets: dict[tuple[int, int], list[_TileBucketChunk]],
    stats: BuildingsStats,
    is_mega_wmo: bool = False,
) -> None:
    """Transform local WMO or M2 triangle soup into `wow:world` coordinates and append to world-ADT buckets.

    Rebases below-sea-level basin placements (`entry.position[1] - z_offset < 0.0`, e.g. Shimmering Flats / Thousand
    Needles) onto `0.0` yards before clamping to `MIN_BUILDING_Z_YARDS` so structures sit cleanly on the clamped DEM
    floor instead of being buried underground (exempting mega-city WMOs unless `bounds_max[1] - z_offset < 0.0` as
    well). Applies `compensate_vertical_height` above `anchor_z` for all M2 placements and non-mega-city WMOs
    (`is_mega_wmo=False`), leaving mega-city WMOs (`>= 250.0` yd) unboosted.

    Args:
        entry: `MODF` or `MDDF` placement record providing position, rotation, and scale.
        tri_positions: Local triangle vertices `(K, 3, 3)` `float32`.
        tri_uvs: Per-corner UVs `(K, 3, 2)` `float32`.
        tri_colors: Per-triangle RGB fallback colors `(K, 3)` `uint8`.
        tri_texture_fdids: Per-triangle texture FileDataIDs `(K,)` `uint32` (`0` for untextured / liquid).
        world_x_off: Map world-grid X offset in ADTs.
        world_y_off: Map world-grid Y offset in ADTs.
        world_extent: Total world grid extent in ADTs (`128.0`).
        z_offset: Map minimum terrain elevation subtracted from world Z yards.
        buckets: Mutable tile bucket mapping updated in place.
        stats: Run counters updated in place with `triangles_out`.
        is_mega_wmo: When True, skip 1:1 vertical height compensation so mega-cities remain flush on slopes.
    """
    tri_count = len(tri_positions)
    if tri_count == 0:
        return

    flat_local = tri_positions.reshape(-1, 3)
    if isinstance(entry, ModfEntry):
        adt_x, adt_y, z_yards = modf_to_world_coords(entry, flat_local)
    else:
        adt_x, adt_y, z_yards = mddf_to_world_coords(entry, flat_local)

    wx_float = adt_x + np.float32(world_x_off)
    wy_float = adt_y + np.float32(world_y_off)
    pos_z = float(entry.position[1]) - z_offset
    z_rel = z_yards - np.float32(z_offset)
    bounds_max_rel = float(entry.bounds_max[1]) - z_offset if isinstance(entry, ModfEntry) else None
    z_adj = baked_structure_height(z_rel, pos_z, bounds_max_rel, is_mega_wmo)

    pos_yards = np.column_stack(
        (
            wx_float * np.float32(ADT_SIZE_YARDS),
            wy_float * np.float32(ADT_SIZE_YARDS),
            z_adj,
        )
    ).astype(np.float32)
    seq_tris = np.arange(tri_count * 3, dtype=np.uint32).reshape(tri_count, 3)
    face_normals = compute_flat_face_normals(pos_yards, seq_tris)

    pos_norm_z = np.column_stack(
        (
            wx_float / np.float32(world_extent),
            wy_float / np.float32(world_extent),
            z_adj,
        )
    ).astype(np.float32)
    pos_norm_z_tri = pos_norm_z.reshape(tri_count, 3, 3)

    cx = wx_float.reshape(tri_count, 3).mean(axis=1)
    cy = wy_float.reshape(tri_count, 3).mean(axis=1)
    tile_wx = np.clip(np.floor(cx), 0, WORLD_SIZE_ADT - 1).astype(np.int32)
    tile_wy = np.clip(np.floor(cy), 0, WORLD_SIZE_ADT - 1).astype(np.int32)

    cell_keys = tile_wx * WORLD_SIZE_ADT + tile_wy
    order = np.argsort(cell_keys, kind="mergesort")
    sorted_keys = cell_keys[order]
    splits = np.flatnonzero(np.diff(sorted_keys)) + 1
    starts = np.concatenate(([0], splits))
    ends = np.concatenate((splits, [len(sorted_keys)]))

    for start, end in zip(starts, ends, strict=True):
        key_int = int(sorted_keys[start])
        wx_cell = key_int // WORLD_SIZE_ADT
        wy_cell = key_int % WORLD_SIZE_ADT
        tri_slice = order[start:end]

        tri_pos = pos_norm_z_tri[tri_slice].reshape(-1, 3)
        tri_uv = tri_uvs[tri_slice].reshape(-1, 2)
        tri_nrm = np.repeat(face_normals[tri_slice], 3, axis=0)
        tri_col = np.repeat(tri_colors[tri_slice], 3, axis=0)
        tri_fdids = tri_texture_fdids[tri_slice]

        stats.triangles_out += len(tri_slice)
        buckets.setdefault((wx_cell, wy_cell), []).append((tri_pos, tri_uv, tri_nrm, tri_col, tri_fdids))


def _bake_placements_into_buckets(
    storage: CascStorage,
    listfile: Listfile,
    placements_by_uid: dict[int, ModfEntry],
    placement: Placement,
    stats: BuildingsStats,
    tiles_dir: Path | None = None,
    *,
    m2_placements_by_uid: dict[int, MddfEntry] | None = None,
) -> dict[tuple[int, int], list[_TileBucketChunk]]:
    """Transform deduplicated WMO and M2 placements into `wow:world` triangles bucketed by world ADT `(wx, wy)`.

    Args:
        storage: Open CASC storage of the client.
        listfile: Loaded listfile.
        placements_by_uid: Deduplicated `MODF` placements keyed by `unique_id`.
        placement: Map placement on the shared `128 x 128` world grid.
        stats: Run counters updated in place.
        tiles_dir: Optional root of the tile volume (`TILES_DIR`) where `3d/tex/{fdid}.webp` textures are exported.
        m2_placements_by_uid: Optional deduplicated `MDDF` placements keyed by `unique_id`.

    Returns:
        Mapping from world ADT `(wx, wy)` to lists of `(positions_norm_z, uvs, normals, colors_rgb,
        triangle_texture_fdids)` chunks ready to concatenate and encode as `WMB2`.
    """
    wmo_cache: dict[int, _CachedWmoAsset | None] = {}
    m2_cache: dict[int, _CachedM2Asset | None] = {}
    material_cache: dict[int, tuple[tuple[int, int, int], int]] = {}
    exported_textures: set[int] = set()
    exported_alpha_textures: set[int] = set()
    tex_dir = tiles_dir / "3d" / "tex" if tiles_dir is not None else None
    buckets: dict[tuple[int, int], list[_TileBucketChunk]] = {}

    z_offset = float(placement.min_terrain_z or 0.0)
    world_x_off = float(placement.world_x)
    world_y_off = float(placement.world_y)
    world_extent = float(WORLD_SIZE_ADT)
    m2_entries = m2_placements_by_uid or {}

    with telemetry.step("buildings.bake", unique_wmos=len(placements_by_uid), unique_m2s=len(m2_entries)) as span:
        for entry in placements_by_uid.values():
            asset = _load_wmo_asset(
                storage,
                listfile,
                entry,
                wmo_cache,
                material_cache,
                tex_dir,
                exported_textures,
                stats,
            )
            if asset is None or not asset.groups:
                continue

            is_mega = _is_mega_wmo(entry)
            for group in asset.groups:
                stats.wmo_groups += 1
                stats.triangles_in += group.raw_triangles

                _append_triangles_to_buckets(
                    entry,
                    group.tri_positions,
                    group.tri_uvs,
                    group.tri_colors,
                    group.tri_texture_fdids,
                    world_x_off=world_x_off,
                    world_y_off=world_y_off,
                    world_extent=world_extent,
                    z_offset=z_offset,
                    buckets=buckets,
                    stats=stats,
                    is_mega_wmo=is_mega,
                )

                if group.liquid_tri_positions is not None and group.liquid_rgb is not None:
                    liq_count = len(group.liquid_tri_positions)
                    liq_uvs = np.zeros((liq_count, 3, 2), dtype=np.float32)
                    liq_colors = np.broadcast_to(
                        np.asarray(group.liquid_rgb, dtype=np.uint8),
                        (liq_count, 3),
                    ).copy()
                    liq_fdids = np.zeros(liq_count, dtype=np.uint32)
                    _append_triangles_to_buckets(
                        entry,
                        group.liquid_tri_positions,
                        liq_uvs,
                        liq_colors,
                        liq_fdids,
                        world_x_off=world_x_off,
                        world_y_off=world_y_off,
                        world_extent=world_extent,
                        z_offset=z_offset,
                        buckets=buckets,
                        stats=stats,
                        is_mega_wmo=is_mega,
                    )

        from .foliage_import import is_foliage_path

        m2_fdids_needed = {
            entry.file_data_id
            for entry in m2_entries.values()
            if entry.file_data_id is not None and entry.file_data_id > 0
        }
        m2_paths_by_fdid = listfile.paths_of(m2_fdids_needed) if m2_fdids_needed else {}

        for m2_entry in m2_entries.values():
            m2_asset = _load_m2_asset(storage, listfile, m2_entry, m2_cache, stats)
            if m2_asset is None:
                continue
            if not m2_asset.path:
                resolved_fdid = m2_entry.file_data_id or (
                    listfile.fdid_of(m2_entry.name_path) if m2_entry.name_path is not None else None
                )
                if resolved_fdid is not None:
                    m2_asset.path = m2_paths_by_fdid.get(resolved_fdid, "") or (m2_entry.name_path or "")
            if m2_asset.raw_extent * m2_entry.scale < MIN_M2_EXTENT_YARDS or len(m2_asset.tri_positions) == 0:
                stats.m2_skipped_small += 1
                continue
            if m2_asset.alpha_texture_fdids and is_foliage_path(m2_asset.path):
                continue

            _ensure_m2_textures_resolved(
                storage,
                m2_asset,
                material_cache,
                tex_dir,
                exported_textures,
                stats,
                exported_alpha_textures=exported_alpha_textures,
            )
            assert m2_asset.tri_colors is not None and m2_asset.tri_texture_fdids is not None
            stats.triangles_in += m2_asset.raw_triangles
            m2_tri_fdids = m2_asset.tri_texture_fdids

            _append_triangles_to_buckets(
                m2_entry,
                m2_asset.tri_positions,
                m2_asset.tri_uvs,
                m2_asset.tri_colors,
                m2_tri_fdids,
                world_x_off=world_x_off,
                world_y_off=world_y_off,
                world_extent=world_extent,
                z_offset=z_offset,
                buckets=buckets,
                stats=stats,
                is_mega_wmo=False,
            )

        span.set_attribute("triangles_out", stats.triangles_out)
        span.set_attribute("textures_written", stats.textures_written)
        span.set_attribute("m2_skipped_small", stats.m2_skipped_small)
        span.set_attribute("tiles", len(buckets))
    return buckets


def _write_building_tiles(
    tiles_dir: Path,
    buckets: dict[tuple[int, int], list[_TileBucketChunk]],
    placement: Placement,
    stats: BuildingsStats,
) -> list[BuildingsTileEntry]:
    """Encode `.wmb` files atomically and merge `TILES_DIR/3d/index.json` across maps.

    Args:
        tiles_dir: Root of the tile volume (`TILES_DIR`).
        buckets: World-ADT buckets produced by `_bake_placements_into_buckets`.
        placement: Map placement whose `world_rect()` scopes `index.json` replacement.
        stats: Run counters updated with `wmb_tiles_written` and `total_bytes`.

    Returns:
        List of `BuildingsTileEntry` records written during this run.
    """
    out_dir = tiles_dir / "3d"
    out_dir.mkdir(parents=True, exist_ok=True)
    written_entries: list[BuildingsTileEntry] = []

    with telemetry.step("buildings.write", tiles=len(buckets)) as span:
        for wx, wy in sorted(buckets):
            chunks = buckets[(wx, wy)]
            if len(chunks) == 1:
                pos_all, uv_all, nrm_all, col_all, fdids_all = chunks[0]
            else:
                pos_all = np.concatenate([c[0] for c in chunks], axis=0)
                uv_all = np.concatenate([c[1] for c in chunks], axis=0)
                nrm_all = np.concatenate([c[2] for c in chunks], axis=0)
                col_all = np.concatenate([c[3] for c in chunks], axis=0)
                fdids_all = np.concatenate([c[4] for c in chunks], axis=0)

            if len(pos_all) == 0:
                continue

            payload = encode_wmb(pos_all, uv_all, nrm_all, col_all, fdids_all)
            filename = f"{wx}_{wy}.wmb"
            dest = out_dir / filename
            tmp = dest.with_name(dest.name + ".part")
            tmp.write_bytes(payload)
            os.replace(tmp, dest)

            tri_count = len(pos_all) // 3
            byte_len = len(payload)
            stats.wmb_tiles_written += 1
            stats.total_bytes += byte_len
            written_entries.append(
                BuildingsTileEntry(
                    wx=wx,
                    wy=wy,
                    file=filename,
                    triangles=tri_count,
                    bytes=byte_len,
                )
            )

        update_buildings_index(
            out_dir / "index.json",
            written_entries,
            replace_rect=placement.world_rect(),
        )
        span.set_attribute("wmb_tiles_written", stats.wmb_tiles_written)
        span.set_attribute("total_bytes", stats.total_bytes)

    return written_entries


def run_buildings(settings: Settings, map_id: int, *, write_db: bool = True) -> BuildingsStats:
    """Bake low-poly 3D building `.wmb` tiles and merge `TILES_DIR/3d/index.json` for one map.

    Args:
        settings: Environment settings (client, tiles and cache folders, database URL).
        map_id: Map id to bake (a key of `KNOWN_MAPS`).
        write_db: When True, refresh `maps.imported_at = now()` on the map's existing `maps` row.

    Returns:
        Summary counts and byte totals of the bake.

    Raises:
        UnknownMapError: If `map_id` is not a known map.
        LayoutError: If the world layout is invalid or an ADT falls outside its recorded footprint.
        ImportFailedError: If `DATABASE_URL` is missing when `write_db` is True.
        MissingFileError: If the map WDT is missing from the listfile and `KNOWN_WDT_FDIDS`.
    """
    name = internal_name(map_id)
    validate_layout(LAYOUT)
    placement = placement_of(map_id)
    stats = BuildingsStats()

    if write_db and settings.database_url is None:
        raise ImportFailedError("DATABASE_URL is not set")

    with telemetry.step("import.buildings", map_id=map_id, map=name):
        with telemetry.step("casc.open", product=settings.wow_product):
            storage = CascStorage(settings.wow_root, settings.wow_product)
        with storage:
            listfile = _load_buildings_listfile(ensure_listfile(settings), name)
            telemetry.log(logging.INFO, "casc.ready", build=storage.build, product=settings.wow_product)
            placements_by_uid, m2_placements_by_uid = _scan_map_objects(
                storage, listfile, map_id, name, placement, stats
            )
            buckets = _bake_placements_into_buckets(
                storage,
                listfile,
                placements_by_uid,
                placement,
                stats,
                tiles_dir=settings.tiles_dir,
                m2_placements_by_uid=m2_placements_by_uid,
            )

        _write_building_tiles(settings.tiles_dir, buckets, placement, stats)

        db_touched = False
        if write_db:
            assert settings.database_url is not None
            with telemetry.step("db.touch_imported_at", table="maps", map_id=map_id):
                db_touched = touch_map_imported_at(settings.database_url, map_id)

        telemetry.log(
            logging.INFO,
            "buildings.summary",
            map_id=map_id,
            adt_entries=stats.adt_entries,
            excluded=stats.excluded,
            without_obj0=stats.without_obj0,
            obj0_read=stats.obj0_read,
            modf_entries=stats.modf_entries,
            unique_wmos=stats.unique_wmos,
            mddf_entries=stats.mddf_entries,
            unique_m2s=stats.unique_m2s,
            m2_skipped_small=stats.m2_skipped_small,
            wmo_groups=stats.wmo_groups,
            triangles_in=stats.triangles_in,
            triangles_out=stats.triangles_out,
            wmb_tiles_written=stats.wmb_tiles_written,
            total_bytes=stats.total_bytes,
            textures_written=stats.textures_written,
            skipped=stats.skipped,
            wmo_errors=stats.wmo_errors,
            m2_errors=stats.m2_errors,
            texture_errors=stats.texture_errors,
            db_written=write_db,
            db_row_updated=db_touched,
        )
    return stats


def run_buildings_maps(settings: Settings, map_ids: Sequence[int], *, write_db: bool = True) -> list[BuildingsStats]:
    """Bake low-poly 3D building tiles for each map in order.

    Args:
        settings: Environment settings (client, tiles and cache folders, database URL).
        map_ids: Map ids to process, in order.
        write_db: When True, each map's `maps.imported_at` timestamp is refreshed after its tiles are written.

    Returns:
        One `BuildingsStats` per map, in the order of `map_ids`.

    Raises:
        UnknownMapError: If any id in `map_ids` is not a known map.
        LayoutError: If the world layout is invalid or an ADT falls outside its recorded footprint.
        ImportFailedError: If `DATABASE_URL` is missing when `write_db` is True.
        MissingFileError: If a map WDT is missing from the listfile and `KNOWN_WDT_FDIDS`.
    """
    return [run_buildings(settings, map_id, write_db=write_db) for map_id in map_ids]
