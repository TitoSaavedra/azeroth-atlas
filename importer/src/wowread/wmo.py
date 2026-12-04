"""WMO placement (`_obj0.adt` `MODF`/`MWMO`/`MWID`), WMO root (`MOHD`/`MOMT`/`MOGI`/`GFID`), and WMO group (`MOGP`) parsing.

Verified on the Forever client (build 1.60.1.71139) against Eastern Kingdoms (`azeroth`) and Stormwind City:

- `_obj0.adt` `MODF` entries are 64 bytes (`<II12f4H`). When `flags & 0x0008` is set (`modf_use_filedataid`), `name_id` is
  the WMO root FileDataID directly; otherwise it indexes `MWID`/`MWMO`. `position` is `(x_east, z_up, y_south)` in yards
  and `scale` is `raw_scale / 1024.0` (defaulting to `1.0` when `0`).
- WMO root chunks: `MOMT` stores `texture_1` directly as a BLP FileDataID when `MOTX` is absent/empty; `GFID` stores
  `num_groups * max(1, num_lod)` uint32 FileDataIDs ordered as `lod * num_groups + group_index`.
- WMO group `MOGP` has a 68-byte header followed by standard subchunks. Classic groups carry `MOPY` (2 bytes/tri,
  collision `material_id == 0xFF`), updated groups carry `MPY2` (4 bytes/tri, collision `material_id == 0xFFFF`), and
  LOD1-LOD3 groups carry `MOBA` render batches without `MOPY`/`MPY2` (`flags & 0x02` selects uint16 `material_id_large`
  at batch byte offset 10). The first `MOTV` subchunk provides per-vertex `(u, v)` texture coordinates for `MOMT.texture_1`.
  Groups with liquid surfaces carry `MOGP.liquid_type` (offset 52, `uint32`) and an `MLIQ` subchunk (`<IIII3fH` header
  followed by `(xverts * yverts)` 8-byte vertex records and `(xtiles * ytiles)` tile flag bytes).
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from struct import Struct

import numpy as np
from numpy.typing import NDArray

from .errors import FormatError
from .wdt import iter_chunks

ADT_SIZE_YARDS: float = 1600.0 / 3.0
LIQUID_CELL_YARDS: float = ADT_SIZE_YARDS / 128.0
MODF_ENTRY_SIZE: int = 64
MODF_FLAG_USE_FILEDATAID: int = 0x0008
MOHD_SIZE: int = 64
MOMT_ENTRY_SIZE: int = 64
MOGI_ENTRY_SIZE: int = 32
MOGP_HEADER_SIZE: int = 68
MOGP_LIQUID_TYPE_OFFSET: int = 52
MLIQ_HEADER_SIZE: int = 30
MOBA_ENTRY_SIZE: int = 24
WMO_GROUP_FLAG_EXTERIOR: int = 0x0008
MOPY_COLLISION_MATERIAL_ID: int = 0xFF
MPY2_COLLISION_MATERIAL_ID: int = 0xFFFF

_MODF_ENTRY = Struct("<II12f4H")
_MOHD_COUNTS = Struct("<9I")
_MOHD_BOUNDS = Struct("<6f2H")
_MOMT_ENTRY = Struct("<16I")
_MOGI_ENTRY = Struct("<I6fi")
_MOGP_FLAGS = Struct("<I")
_MLIQ_HEADER = Struct("<IIII3fH")
_MOBA_BATCH = Struct("<6HI3H2B")
_U32 = Struct("<I")


@dataclass(frozen=True, slots=True)
class ModfEntry:
    """One WMO placement record parsed from an `_obj0.adt` `MODF` chunk.

    Attributes:
        file_data_id: WMO root FileDataID when `flags & 0x0008` is set, else `None`.
        name_path: Normalized WMO client path from `MWMO`/`MWID` when `flags & 0x0008` is clear, else `None`.
        unique_id: Globally unique placement identifier across ADTs.
        position: World placement `(x_east, z_up, y_south)` in yards as stored in `MODF`.
        rotation_deg: Euler rotation `(rx, ry, rz)` in degrees.
        bounds_min: World-space AABB minimum `(x, y, z)` in `MODF` coordinates.
        bounds_max: World-space AABB maximum `(x, y, z)` in `MODF` coordinates.
        scale: Uniform placement scale (`raw_scale / 1024.0`, or `1.0` when `raw_scale == 0`).
        flags: Raw 16-bit `MODF` flags.
        doodad_set: Active doodad set index.
        name_set: Active name set index.
    """

    file_data_id: int | None
    name_path: str | None
    unique_id: int
    position: tuple[float, float, float]
    rotation_deg: tuple[float, float, float]
    bounds_min: tuple[float, float, float]
    bounds_max: tuple[float, float, float]
    scale: float
    flags: int
    doodad_set: int
    name_set: int


@dataclass(frozen=True, slots=True)
class WmoMaterial:
    """One WMO material record parsed from `MOMT` (and optional `MOTX`).

    Attributes:
        flags: Raw 32-bit material flags.
        shader: WMO shader ID.
        blend_mode: Blend mode index.
        texture_1: Diffuse texture FileDataID (or `MOTX` byte offset when `MOTX` is non-empty).
        texture_1_name: Resolved texture path from `MOTX` when `MOTX` is present and non-empty, else `None`.
        diffuse_color: Packed BGRA diffuse/emissive tint from `MOMT`.
    """

    flags: int
    shader: int
    blend_mode: int
    texture_1: int
    texture_1_name: str | None
    diffuse_color: int


@dataclass(frozen=True, slots=True)
class WmoGroupInfo:
    """Metadata for one WMO group from the root `MOGI` chunk.

    Attributes:
        flags: 32-bit group flags (`0x0008` marks exterior/outdoor groups).
        bounds_min: Group-local AABB minimum `(x, y, z)` in yards.
        bounds_max: Group-local AABB maximum `(x, y, z)` in yards.
        name_offset: Offset into `MOGN`, or `-1` when unnamed.
    """

    flags: int
    bounds_min: tuple[float, float, float]
    bounds_max: tuple[float, float, float]
    name_offset: int

    @property
    def is_exterior(self) -> bool:
        """Return whether this group has the exterior flag (`0x0008`) set.

        Returns:
            True when `flags & WMO_GROUP_FLAG_EXTERIOR` is non-zero.
        """
        return bool(self.flags & WMO_GROUP_FLAG_EXTERIOR)


@dataclass(frozen=True, slots=True)
class WmoRoot:
    """Parsed WMO root metadata (`MOHD`, `MOMT`, `MOGI`, `GFID`, optional `MOTX`).

    Attributes:
        num_textures: Material count declared in `MOHD`.
        num_groups: Group count declared in `MOHD`.
        num_portals: Portal count declared in `MOHD`.
        wmo_id: WMO ID from `MOHD`.
        flags: 16-bit root flags from `MOHD`.
        num_lod: LOD level count from `MOHD` (`0` when only base LOD0 exists).
        bounds_min: Root-local AABB minimum `(x, y, z)` in yards.
        bounds_max: Root-local AABB maximum `(x, y, z)` in yards.
        materials: Parsed `MOMT` materials.
        groups: Parsed `MOGI` group metadata records.
        group_fdids: Flat `GFID` FileDataIDs (`lod * num_groups + group_index`).
    """

    num_textures: int
    num_groups: int
    num_portals: int
    wmo_id: int
    flags: int
    num_lod: int
    bounds_min: tuple[float, float, float]
    bounds_max: tuple[float, float, float]
    materials: tuple[WmoMaterial, ...]
    groups: tuple[WmoGroupInfo, ...]
    group_fdids: tuple[int, ...]

    def group_fdid(self, group_index: int, preferred_lod: int = 2) -> int | None:
        """Resolve the FileDataID for a WMO group, preferring a lower-detail LOD when available.

        Checks `preferred_lod` in `GFID` first and falls back to base LOD0 if that LOD slot is absent or zero.

        Args:
            group_index: Zero-based group index in `[0, num_groups)`.
            preferred_lod: Preferred LOD level (`0` for full detail, `2` or `3` for lower-detail meshes).

        Returns:
            Non-zero FileDataID for the selected LOD or LOD0 fallback, or `None` when `GFID` has no entry.

        Raises:
            IndexError: If `group_index` is outside `[0, num_groups)`.
        """
        if group_index < 0 or group_index >= self.num_groups:
            raise IndexError(f"group_index {group_index} out of range for num_groups={self.num_groups}")
        if self.num_groups == 0 or not self.group_fdids:
            return None

        lod_count = len(self.group_fdids) // self.num_groups
        if lod_count == 0:
            return None

        if 0 <= preferred_lod < lod_count:
            preferred = self.group_fdids[preferred_lod * self.num_groups + group_index]
            if preferred != 0:
                return preferred

        base = self.group_fdids[group_index]
        return base if base != 0 else None


@dataclass(frozen=True, slots=True)
class WmoLiquidMesh:
    """Parsed WMO group liquid surface mesh from `MOGP.liquid_type` and the `MLIQ` subchunk.

    Attributes:
        vertices: Local liquid grid vertices as `(N, 3)` `float32` in yards (`+Z` up).
        triangles: Liquid quad triangles (two per active tile) as `(M, 3)` `uint32`.
        liquid_type: `LiquidType.db2` identifier read from `MOGP` header offset `52`.
    """

    vertices: NDArray[np.float32]
    triangles: NDArray[np.uint32]
    liquid_type: int


@dataclass(frozen=True, slots=True)
class WmoGroupMesh:
    """Parsed geometry and material indices for one WMO group (`MOGP`).

    Attributes:
        flags: 32-bit `MOGP` group flags (`0x0008` marks exterior/outdoor geometry).
        vertices: Local vertex positions as `(N, 3)` `float32` in yards (`+Z` up).
        uvs: Per-vertex texture coordinates from the first `MOTV` subchunk as `(N, 2)` `float32`.
        triangles: Filtered triangle vertex indices as `(M, 3)` `uint32`.
        material_ids: Per-triangle material indices into `WmoRoot.materials` as `(M,)` `uint8`.
        liquid: Optional parsed `MLIQ` liquid surface mesh when present with at least one active tile.
    """

    flags: int
    vertices: NDArray[np.float32]
    uvs: NDArray[np.float32]
    triangles: NDArray[np.uint32]
    material_ids: NDArray[np.uint8]
    liquid: WmoLiquidMesh | None = None

    @property
    def is_exterior(self) -> bool:
        """Return whether this `MOGP` mesh has the exterior flag (`0x0008`) set.

        Returns:
            True when `flags & WMO_GROUP_FLAG_EXTERIOR` is non-zero.
        """
        return bool(self.flags & WMO_GROUP_FLAG_EXTERIOR)


def _read_c_string(table: memoryview, offset: int, table_name: str) -> str:
    """Read a null-terminated UTF-8 string from a chunk string table.

    Args:
        table: Raw string-table bytes (`MWMO` or `MOTX`).
        offset: Byte offset into `table`.
        table_name: Chunk name used in error messages.

    Returns:
        Decoded string up to the first NUL byte.

    Raises:
        FormatError: If `offset` is negative or past the end of `table`.
    """
    if offset < 0 or offset >= len(table):
        raise FormatError(f"{table_name} string offset {offset} out of bounds (size {len(table)})")
    raw = bytes(table[offset:])
    end = raw.find(b"\x00")
    if end != -1:
        raw = raw[:end]
    return raw.decode("utf-8", errors="replace")


def parse_obj0_modf(data: bytes | memoryview) -> list[ModfEntry]:
    """Parse WMO placements from an `_obj0.adt` file (`MODF` and optional `MWMO`/`MWID`).

    Args:
        data: Raw bytes of the `_obj0.adt` file.

    Returns:
        List of `ModfEntry` records in file order (empty list when `MODF` is absent or empty).

    Raises:
        FormatError: If chunk framing is malformed, `MODF` length is not a multiple of 64 bytes, or a legacy
            placement lacks valid `MWID`/`MWMO` string-table entries.
    """
    mwmo: memoryview | None = None
    mwid: memoryview | None = None
    modf_payloads: list[memoryview] = []

    for chunk_id, payload in iter_chunks(data):
        if chunk_id == "MWMO":
            mwmo = payload
        elif chunk_id == "MWID":
            mwid = payload
        elif chunk_id == "MODF":
            modf_payloads.append(payload)

    if not modf_payloads:
        return []

    entries: list[ModfEntry] = []
    for modf in modf_payloads:
        if len(modf) % MODF_ENTRY_SIZE != 0:
            raise FormatError(f"MODF payload is {len(modf)} bytes, expected a multiple of {MODF_ENTRY_SIZE}")
        count = len(modf) // MODF_ENTRY_SIZE
        for idx in range(count):
            (
                name_id,
                unique_id,
                px,
                py,
                pz,
                rx,
                ry,
                rz,
                bmin_x,
                bmin_y,
                bmin_z,
                bmax_x,
                bmax_y,
                bmax_z,
                flags,
                doodad_set,
                name_set,
                raw_scale,
            ) = _MODF_ENTRY.unpack_from(modf, idx * MODF_ENTRY_SIZE)

            if flags & MODF_FLAG_USE_FILEDATAID:
                file_data_id: int | None = name_id
                name_path: str | None = None
            else:
                if mwid is None or mwmo is None:
                    raise FormatError("MODF placement without modf_use_filedataid (0x0008) requires MWID and MWMO")
                mwid_off = name_id * _U32.size
                if mwid_off + _U32.size > len(mwid):
                    raise FormatError(f"MODF name_id {name_id} exceeds MWID entries ({len(mwid) // _U32.size})")
                (str_offset,) = _U32.unpack_from(mwid, mwid_off)
                file_data_id = None
                name_path = _read_c_string(mwmo, str_offset, "MWMO").replace("\\", "/")

            entries.append(
                ModfEntry(
                    file_data_id=file_data_id,
                    name_path=name_path,
                    unique_id=unique_id,
                    position=(px, py, pz),
                    rotation_deg=(rx, ry, rz),
                    bounds_min=(bmin_x, bmin_y, bmin_z),
                    bounds_max=(bmax_x, bmax_y, bmax_z),
                    scale=(raw_scale / 1024.0) if raw_scale else 1.0,
                    flags=flags,
                    doodad_set=doodad_set,
                    name_set=name_set,
                )
            )
    return entries


def parse_wmo_root(data: bytes | memoryview) -> WmoRoot:
    """Parse a WMO root file (`MOHD`, `MOMT`, `MOGI`, `GFID`, and optional `MOTX`).

    Args:
        data: Raw bytes of the WMO root file.

    Returns:
        Parsed `WmoRoot` descriptor.

    Raises:
        FormatError: If chunk framing is malformed, `MOHD` is missing or shorter than 64 bytes, or `MOMT`, `MOGI`, or
            `GFID` has an invalid record size.
    """
    chunks: dict[str, memoryview] = {}
    for chunk_id, payload in iter_chunks(data):
        chunks.setdefault(chunk_id, payload)

    mohd = chunks.get("MOHD")
    if mohd is None:
        raise FormatError("WMO root file has no MOHD chunk")
    if len(mohd) < MOHD_SIZE:
        raise FormatError(f"MOHD chunk is {len(mohd)} bytes, expected at least {MOHD_SIZE}")

    num_textures, num_groups, num_portals, _lights, _dnames, _ddefs, _dsets, _ambient, wmo_id = _MOHD_COUNTS.unpack_from(
        mohd, 0
    )
    bmin_x, bmin_y, bmin_z, bmax_x, bmax_y, bmax_z, flags, num_lod = _MOHD_BOUNDS.unpack_from(mohd, 36)

    motx = chunks.get("MOTX")
    has_motx = motx is not None and len(motx) > 0

    materials: list[WmoMaterial] = []
    momt = chunks.get("MOMT")
    if momt is not None:
        if len(momt) % MOMT_ENTRY_SIZE != 0:
            raise FormatError(f"MOMT chunk is {len(momt)} bytes, expected a multiple of {MOMT_ENTRY_SIZE}")
        for idx in range(len(momt) // MOMT_ENTRY_SIZE):
            vals = _MOMT_ENTRY.unpack_from(momt, idx * MOMT_ENTRY_SIZE)
            tex1 = vals[3]
            tex1_name = (
                _read_c_string(motx, tex1, "MOTX").replace("\\", "/")
                if (has_motx and motx is not None and tex1 < len(motx))
                else None
            )
            materials.append(
                WmoMaterial(
                    flags=vals[0],
                    shader=vals[1],
                    blend_mode=vals[2],
                    texture_1=tex1,
                    texture_1_name=tex1_name,
                    diffuse_color=vals[7],
                )
            )

    groups: list[WmoGroupInfo] = []
    mogi = chunks.get("MOGI")
    if mogi is not None:
        if len(mogi) % MOGI_ENTRY_SIZE != 0:
            raise FormatError(f"MOGI chunk is {len(mogi)} bytes, expected a multiple of {MOGI_ENTRY_SIZE}")
        for idx in range(len(mogi) // MOGI_ENTRY_SIZE):
            g_flags, gx0, gy0, gz0, gx1, gy1, gz1, name_off = _MOGI_ENTRY.unpack_from(mogi, idx * MOGI_ENTRY_SIZE)
            groups.append(
                WmoGroupInfo(
                    flags=g_flags,
                    bounds_min=(gx0, gy0, gz0),
                    bounds_max=(gx1, gy1, gz1),
                    name_offset=name_off,
                )
            )

    group_fdids: tuple[int, ...] = ()
    gfid = chunks.get("GFID")
    if gfid is not None:
        if len(gfid) % _U32.size != 0:
            raise FormatError(f"GFID chunk is {len(gfid)} bytes, expected a multiple of 4")
        count = len(gfid) // _U32.size
        group_fdids = Struct(f"<{count}I").unpack_from(gfid, 0)

    return WmoRoot(
        num_textures=num_textures,
        num_groups=num_groups,
        num_portals=num_portals,
        wmo_id=wmo_id,
        flags=flags,
        num_lod=num_lod,
        bounds_min=(bmin_x, bmin_y, bmin_z),
        bounds_max=(bmax_x, bmax_y, bmax_z),
        materials=tuple(materials),
        groups=tuple(groups),
        group_fdids=group_fdids,
    )


def _extract_material_mask(
    tri_count: int,
    *,
    mpy2: memoryview | None,
    mopy: memoryview | None,
    moba: memoryview | None,
) -> tuple[NDArray[np.bool_], NDArray[np.uint8]]:
    """Derive per-triangle visibility mask and material IDs from `MPY2`, `MOPY`, or `MOBA`.

    Args:
        tri_count: Number of triangles from `MOVI`.
        mpy2: Optional `MPY2` subchunk payload (4 bytes per triangle: `uint16 flags, uint16 material_id`).
        mopy: Optional `MOPY` subchunk payload (2 bytes per triangle: `uint8 flags, uint8 material_id`).
        moba: Optional `MOBA` subchunk payload (24 bytes per render batch; used by LOD1-LOD3 files).

    Returns:
        Tuple `(keep_mask, material_ids)` where `keep_mask` is `(tri_count,)` bool excluding collision-only faces and
        `material_ids` is `(kept_count,)` `uint8`.

    Raises:
        FormatError: If `MPY2`/`MOPY` size mismatches `tri_count`, or `MOBA` batches are malformed or out of bounds.
    """
    if tri_count == 0:
        return np.zeros(0, dtype=np.bool_), np.zeros(0, dtype=np.uint8)

    if mpy2 is not None:
        if len(mpy2) != tri_count * 4:
            raise FormatError(f"MPY2 chunk is {len(mpy2)} bytes for {tri_count} triangles, expected {tri_count * 4}")
        raw = np.frombuffer(mpy2, dtype="<u2").reshape(tri_count, 2)
        mat_ids = raw[:, 1]
        keep = mat_ids != MPY2_COLLISION_MATERIAL_ID
        return keep, mat_ids[keep].astype(np.uint8)

    if mopy is not None:
        if len(mopy) != tri_count * 2:
            raise FormatError(f"MOPY chunk is {len(mopy)} bytes for {tri_count} triangles, expected {tri_count * 2}")
        raw = np.frombuffer(mopy, dtype=np.uint8).reshape(tri_count, 2)
        mat_ids = raw[:, 1]
        keep = mat_ids != MOPY_COLLISION_MATERIAL_ID
        return keep, mat_ids[keep].astype(np.uint8)

    if moba is not None:
        if len(moba) % MOBA_ENTRY_SIZE != 0:
            raise FormatError(f"MOBA chunk is {len(moba)} bytes, expected a multiple of {MOBA_ENTRY_SIZE}")
        mat_arr = np.full(tri_count, MPY2_COLLISION_MATERIAL_ID, dtype=np.uint32)
        index_count = tri_count * 3
        for idx in range(len(moba) // MOBA_ENTRY_SIZE):
            *_, mat_large, start_idx, count, _min_v, _max_v, b_flags, mat_small = _MOBA_BATCH.unpack_from(
                moba, idx * MOBA_ENTRY_SIZE
            )
            if count == 0:
                continue
            if start_idx % 3 != 0 or count % 3 != 0 or start_idx + count > index_count:
                raise FormatError(
                    f"MOBA batch {idx} range [{start_idx}, {start_idx + count}) invalid for {index_count} indices"
                )
            mat_id = mat_large if (b_flags & 0x02) else mat_small
            mat_arr[start_idx // 3 : (start_idx + count) // 3] = mat_id
        keep = mat_arr != MPY2_COLLISION_MATERIAL_ID
        return keep, mat_arr[keep].astype(np.uint8)

    return np.ones(tri_count, dtype=np.bool_), np.zeros(tri_count, dtype=np.uint8)


def _parse_mliq(mliq: memoryview, liquid_type: int) -> WmoLiquidMesh | None:
    """Parse an `MLIQ` subchunk into local liquid grid vertices and active quad triangles.

    Each active tile (`(flag & 0x0F) != 0x0F`) expands into two counter-clockwise triangles (`+Z` up) over the
    `(xverts, yverts)` grid spaced at `LIQUID_CELL_YARDS` (`533.33333 / 128`). Non-finite or zero vertex heights fall
    back to `base_z` so inactive/uninitialized entries never cause vertical spikes.

    Args:
        mliq: Raw `MLIQ` subchunk payload bytes.
        liquid_type: `LiquidType.db2` identifier from `MOGP` header offset `52`.

    Returns:
        `WmoLiquidMesh` when at least one liquid tile is active, or `None` when empty or all tiles are masked (`0x0F`).

    Raises:
        FormatError: If `MLIQ` is shorter than 30 bytes, vertex counts do not cover `(xtiles + 1, ytiles + 1)`, or the
            payload is truncated below its declared vertex and tile flag buffers.
    """
    if len(mliq) < MLIQ_HEADER_SIZE:
        raise FormatError(f"MLIQ chunk is {len(mliq)} bytes, expected at least {MLIQ_HEADER_SIZE}")

    xverts, yverts, xtiles, ytiles, base_x, base_y, base_z, _material_id = _MLIQ_HEADER.unpack_from(mliq, 0)
    if xtiles == 0 or ytiles == 0:
        return None
    if xverts < xtiles + 1 or yverts < ytiles + 1:
        raise FormatError(
            f"MLIQ vertex grid ({xverts}x{yverts}) is smaller than required ({xtiles + 1}x{ytiles + 1})"
        )

    vert_count = xverts * yverts
    tile_count = xtiles * ytiles
    expected_size = MLIQ_HEADER_SIZE + vert_count * 8 + tile_count
    if len(mliq) < expected_size:
        raise FormatError(f"MLIQ chunk is {len(mliq)} bytes, expected at least {expected_size}")

    flags = np.frombuffer(
        mliq,
        dtype=np.uint8,
        count=tile_count,
        offset=MLIQ_HEADER_SIZE + vert_count * 8,
    ).reshape(ytiles, xtiles)
    active = (flags & 0x0F) != 0x0F
    if not np.any(active):
        return None

    raw_verts = np.frombuffer(
        mliq,
        dtype="<f4",
        count=vert_count * 2,
        offset=MLIQ_HEADER_SIZE,
    ).reshape(yverts, xverts, 2)
    heights = raw_verts[:, :, 1].astype(np.float32, copy=True)
    invalid_heights = ~np.isfinite(heights) | (heights == 0.0)
    if np.any(invalid_heights):
        heights[invalid_heights] = np.float32(base_z)

    xs = np.float32(base_x) + np.arange(xverts, dtype=np.float32) * np.float32(LIQUID_CELL_YARDS)
    ys = np.float32(base_y) + np.arange(yverts, dtype=np.float32) * np.float32(LIQUID_CELL_YARDS)
    grid_x, grid_y = np.meshgrid(xs, ys)
    vertices = np.column_stack((grid_x.ravel(), grid_y.ravel(), heights.ravel())).astype(np.float32)

    ty, tx = np.nonzero(active)
    i00 = (ty * xverts + tx).astype(np.uint32)
    i10 = i00 + 1
    i01 = ((ty + 1) * xverts + tx).astype(np.uint32)
    i11 = i01 + 1
    tri1 = np.column_stack((i00, i10, i11))
    tri2 = np.column_stack((i00, i11, i01))
    triangles = np.stack((tri1, tri2), axis=1).reshape(-1, 3)

    return WmoLiquidMesh(vertices=vertices, triangles=triangles, liquid_type=liquid_type)


def parse_wmo_group(data: bytes | memoryview) -> WmoGroupMesh:
    """Parse one WMO group file (`MOGP` header plus `MOVT`, `MOTV`, `MOVI`, `MLIQ`, and `MPY2`/`MOPY`/`MOBA`).

    Collision-only faces (`material_id == 0xFF` in `MOPY` or `0xFFFF` in `MPY2`) are filtered out. For LOD1-LOD3 group
    files that omit `MOPY`/`MPY2`, per-triangle material IDs are reconstructed from `MOBA` render batches. When `MOTV` is
    present, the first `MOTV` subchunk is parsed as `(u, v)` `float32` pairs and padded/defaulted to zeros if absent or
    shorter than `MOVT`. When `MLIQ` is present, active liquid tiles are parsed into `WmoLiquidMesh` tagged with
    `MOGP.liquid_type`.

    Args:
        data: Raw bytes of the WMO group file.

    Returns:
        `WmoGroupMesh` containing local vertices `(N, 3)` float32, texture coordinates `(N, 2)` float32, filtered
        triangles `(M, 3)` uint32, per-triangle material IDs `(M,)` uint8, `MOGP` flags, and optional `liquid` mesh.

    Raises:
        FormatError: If `MOGP` is missing or truncated, or `MOVT`/`MOTV`/`MOVI`/`MLIQ`/`MOPY`/`MPY2`/`MOBA` sizes are
            invalid.
    """
    mogp: memoryview | None = None
    for chunk_id, payload in iter_chunks(data):
        if chunk_id == "MOGP":
            mogp = payload
            break

    if mogp is None:
        raise FormatError("WMO group file has no MOGP chunk")
    if len(mogp) < MOGP_HEADER_SIZE:
        raise FormatError(f"MOGP chunk is {len(mogp)} bytes, expected at least {MOGP_HEADER_SIZE}")

    (flags,) = _MOGP_FLAGS.unpack_from(mogp, 8)
    (liquid_type,) = _U32.unpack_from(mogp, MOGP_LIQUID_TYPE_OFFSET)
    subchunks: dict[str, memoryview] = {}
    for sub_id, sub_payload in iter_chunks(mogp[MOGP_HEADER_SIZE:]):
        subchunks.setdefault(sub_id, sub_payload)

    movt = subchunks.get("MOVT")
    if movt is None or len(movt) == 0:
        vertices = np.zeros((0, 3), dtype=np.float32)
    else:
        if len(movt) % 12 != 0:
            raise FormatError(f"MOVT chunk is {len(movt)} bytes, expected a multiple of 12")
        vertices = np.frombuffer(movt, dtype="<f4").reshape(-1, 3).astype(np.float32, copy=True)

    uvs = np.zeros((len(vertices), 2), dtype=np.float32)
    motv = subchunks.get("MOTV")
    if motv is not None and len(motv) > 0:
        if len(motv) % 8 != 0:
            raise FormatError(f"MOTV chunk is {len(motv)} bytes, expected a multiple of 8")
        raw_uvs = np.frombuffer(motv, dtype="<f4").reshape(-1, 2)
        uv_count = min(len(raw_uvs), len(vertices))
        if uv_count > 0:
            uvs[:uv_count] = raw_uvs[:uv_count]

    movi = subchunks.get("MOVI")
    if movi is None or len(movi) == 0:
        raw_tris = np.zeros((0, 3), dtype=np.uint32)
    else:
        if len(movi) % 6 != 0:
            raise FormatError(f"MOVI chunk is {len(movi)} bytes, expected a multiple of 6")
        raw_tris = np.frombuffer(movi, dtype="<u2").reshape(-1, 3).astype(np.uint32, copy=True)

    tri_count = len(raw_tris)
    if tri_count > 0 and (len(vertices) == 0 or int(raw_tris.max()) >= len(vertices)):
        raise FormatError(f"MOVI references vertex {int(raw_tris.max())} with only {len(vertices)} MOVT vertices")

    keep, material_ids = _extract_material_mask(
        tri_count,
        mpy2=subchunks.get("MPY2"),
        mopy=subchunks.get("MOPY"),
        moba=subchunks.get("MOBA"),
    )
    triangles = raw_tris[keep]

    mliq_payload = subchunks.get("MLIQ")
    liquid = _parse_mliq(mliq_payload, liquid_type) if mliq_payload is not None else None

    return WmoGroupMesh(
        flags=flags,
        vertices=vertices,
        uvs=uvs,
        triangles=triangles,
        material_ids=material_ids,
        liquid=liquid,
    )


def _rotation_matrix_y_x_z(rx_deg: float, ry_deg: float, rz_deg: float) -> NDArray[np.float64]:
    """Build the 3 x 3 rotation matrix `Ry(ry) @ Rx(rx) @ Rz(rz)` in `MODF` space.

    Args:
        rx_deg: Rotation around `MODF` X axis in degrees.
        ry_deg: Rotation around `MODF` Y (vertical) axis in degrees.
        rz_deg: Rotation around `MODF` Z axis in degrees.

    Returns:
        `(3, 3)` `float64` rotation matrix.
    """
    ax, ay, az = math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)
    cx, sx = math.cos(ax), math.sin(ax)
    cy, sy = math.cos(ay), math.sin(ay)
    cz, sz = math.cos(az), math.sin(az)

    rx_m = np.array([[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]], dtype=np.float64)
    ry_m = np.array([[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]], dtype=np.float64)
    rz_m = np.array([[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    return ry_m @ rx_m @ rz_m


def modf_to_world_coords(
    entry: ModfEntry,
    vertices: NDArray[np.float32],
) -> tuple[NDArray[np.float32], NDArray[np.float32], NDArray[np.float32]]:
    """Transform local WMO vertices into map-local ADT coordinates and yard elevations.

    Verified against Stormwind City and Elwynn `MODF.bounds_min`/`bounds_max` (error <= 0.002 yd) and
    `parse_root_heights`: local WMO `(lx, ly, lz)` (`+Z` up) is scaled by `entry.scale`, swizzled to `(ly, lz, lx)` in
    `MODF` space (`X` East, `Y` Up, `Z` South), rotated by `Ry(ry) @ Rx(rx) @ Rz(rz)`, translated by `entry.position`,
    and divided horizontally by `ADT_SIZE_YARDS` (`1600 / 3`).

    Args:
        entry: `MODF` placement record providing position, Euler angles, and uniform scale.
        vertices: Local WMO vertices as `(N, 3)` `float32` array.

    Returns:
        Tuple `(adt_x_float, adt_y_float, z_yards)` of `(N,)` `float32` arrays, where `(adt_x_float, adt_y_float)` are
        fractional map-local ADT coordinates in `[0, 64)` and `z_yards` matches root ADT terrain altitudes.

    Raises:
        ValueError: If `vertices` does not have shape `(N, 3)`.
    """
    verts = np.asarray(vertices, dtype=np.float64)
    if verts.ndim != 2 or verts.shape[1] != 3:
        raise ValueError(f"expected vertices with shape (N, 3), got {verts.shape}")

    if len(verts) == 0:
        empty = np.zeros(0, dtype=np.float32)
        return empty, empty, empty

    scaled = verts * float(entry.scale)
    swizzled = np.column_stack((scaled[:, 1], scaled[:, 2], scaled[:, 0]))
    rot = _rotation_matrix_y_x_z(*entry.rotation_deg)
    pos = np.array(entry.position, dtype=np.float64)
    world = swizzled @ rot.T + pos

    adt_x = (world[:, 0] / ADT_SIZE_YARDS).astype(np.float32)
    adt_y = (world[:, 2] / ADT_SIZE_YARDS).astype(np.float32)
    z_yards = world[:, 1].astype(np.float32)
    return adt_x, adt_y, z_yards
