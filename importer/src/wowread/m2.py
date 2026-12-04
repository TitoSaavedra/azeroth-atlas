"""M2 placement (`_obj0.adt` `MDDF`/`MMDX`/`MMID`), M2 model (`MD21`/`MD20`/`SFID`/`TXID`/`LDV1`), and `.skin` parsing.

Verified on the Forever client (build 1.60.1.71139) against Kalimdor (`kalimdor`) and Eastern Kingdoms (`azeroth`):

- `_obj0.adt` `MDDF` entries are 36 bytes (`<II3f3fHH`). When `flags & 0x0040` (`MDDF_FLAG_USE_FILEDATAID`) is set,
  `name_id` is the M2 FileDataID directly; otherwise it indexes `MMID`/`MMDX`. `position` is `(x_east, z_up, y_south)`
  in yards and `scale` is `raw_scale / 1024.0` (defaulting to `1.0` when `0`).
- Modern M2 files use forward 4-byte ASCII chunk headers (`<4sI`, not reversed): `MD21` wraps the `MD20` header
  (`nVertices`/`ofsVertices` at `0x3C` with 48-byte `M2Vertex` records whose primary `uv1` is at byte offset `32..40`,
  `nMaterials`/`ofsMaterials` at `0x70` with 4-byte `M2Material` `<2H` records `(flags, blending_mode)`,
  `nTexLookup`/`ofsTexLookup` at `0x80`, and `bounding_box` at `0xA0`), `SFID` lists `.skin` FileDataIDs, `TXID` lists
  diffuse texture FileDataIDs, and `LDV1` indicates LOD skin vertex bases via `SKIN.boneCountMax`.
- `.skin` files (`SKIN` magic, `<11I` header counts/offsets including `boneCountMax` at `0x2C`) map `M2Batch` entries
  (`24` bytes `<Bb11H`, with `materialIndex` at field `6` and `textureComboIndex` at field `9`) and 48-byte
  `M2SkinSection` submeshes (`<10H7f`) to `M2Header.vertices` via `skin_vertices[skin_indices] + vertex_base`,
  deduplicating multi-pass batches per submesh in favor of the first diffuse pass (`texture_fdid > 0`).
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from struct import Struct

import numpy as np
from numpy.typing import NDArray

from .errors import FormatError
from .wdt import iter_chunks
from .wmo import ADT_SIZE_YARDS, _read_c_string, _rotation_matrix_y_x_z

MDDF_ENTRY_SIZE: int = 36
MDDF_FLAG_USE_FILEDATAID: int = 0x0040
M2_VERTEX_SIZE: int = 48
M2_MATERIAL_SIZE: int = 4
M2_SKIN_SECTION_SIZE: int = 48
M2_BATCH_SIZE: int = 24
M2_HEADER_MIN_SIZE: int = 0xB8
SKIN_HEADER_SIZE: int = 48

_CHUNK_HEADER = Struct("<4sI")
_MDDF_ENTRY = Struct("<II3f3fHH")
_U32 = Struct("<I")
_PAIR_U32 = Struct("<2I")
_BBOX = Struct("<6f")
_SKIN_HEADER = Struct("<11I")
_SKIN_SECTION = Struct("<10H7f")
_M2_BATCH = Struct("<Bb11H")


@dataclass(frozen=True, slots=True)
class MddfEntry:
    """One M2 doodad placement record parsed from an `_obj0.adt` `MDDF` chunk.

    Attributes:
        file_data_id: M2 FileDataID when `flags & 0x0040` is set, else `None`.
        name_path: Normalized M2 client path from `MMDX`/`MMID` when `flags & 0x0040` is clear, else `None`.
        unique_id: Globally unique placement identifier across ADTs.
        position: World placement `(x_east, z_up, y_south)` in yards as stored in `MDDF`.
        rotation_deg: Euler rotation `(rx, ry, rz)` in degrees.
        scale: Uniform placement scale (`raw_scale / 1024.0`, or `1.0` when `raw_scale == 0`).
        flags: Raw 16-bit `MDDF` flags.
    """

    file_data_id: int | None
    name_path: str | None
    unique_id: int
    position: tuple[float, float, float]
    rotation_deg: tuple[float, float, float]
    scale: float
    flags: int


@dataclass(frozen=True, slots=True)
class M2Header:
    """Parsed M2 model geometry vertices, UV coordinates, texture lookup tables, and LOD/skin FileDataIDs.

    Attributes:
        vertices: Local vertex positions as `(N, 3)` `float32` in yards (`+Z` up).
        uvs: Primary vertex texture coordinates (`uv1` at `M2Vertex` offset `32..40`) as `(N, 2)` `float32`.
        tex_lookup: `MD20` texture combo indirection table mapping `M2Batch.textureComboIndex` into `texture_fdids`.
        skin_fdids: `.skin` FileDataIDs from `SFID` (`LOD0` first, optional lower-detail LOD skins after).
        texture_fdids: Diffuse BLP texture FileDataIDs from `TXID`.
        has_ldv1: True when the `LDV1` chunk is present, meaning LOD `.skin` files use `boneCountMax` as `vertex_base`.
        bounding_box: Root `MD20` bounding box `(min_xyz, max_xyz)` from offset `0xA0`.
        materials_blending_modes: Per-material `blending_mode` from `MD20` `nMaterials`/`ofsMaterials` at `0x70`
            (`0` = Opaque, `1` = AlphaKey, `>= 2` = Alpha/Additive/etc.).
    """

    vertices: NDArray[np.float32]
    uvs: NDArray[np.float32]
    tex_lookup: tuple[int, ...]
    skin_fdids: tuple[int, ...]
    texture_fdids: tuple[int, ...]
    has_ldv1: bool
    bounding_box: tuple[tuple[float, float, float], tuple[float, float, float]] = (
        (0.0, 0.0, 0.0),
        (0.0, 0.0, 0.0),
    )
    materials_blending_modes: tuple[int, ...] = ()


@dataclass(frozen=True, slots=True)
class M2SkinMesh:
    """Parsed `.skin` submesh triangles and resolved per-triangle diffuse texture FileDataIDs.

    Attributes:
        triangles: Triangle vertex indices into `M2Header.vertices` as `(M, 3)` `uint32`.
        triangle_texture_fdids: Per-triangle diffuse texture FileDataID from `M2Header.texture_fdids` as `(M,)`
            `uint32` (`0` when untextured or out of range).
        bone_count_max: Cumulative vertex base offset stored at `.skin` header offset `0x2C`.
        alpha_texture_fdids: Set of diffuse texture FileDataIDs (`> 0`) used by any batch whose material has
            `blending_mode >= 1` (`AlphaKey` / `Alpha` / additive foliage and fences).
    """

    triangles: NDArray[np.uint32]
    triangle_texture_fdids: NDArray[np.uint32]
    bone_count_max: int
    alpha_texture_fdids: frozenset[int] = frozenset()


def iter_m2_chunks(data: bytes | memoryview) -> Iterator[tuple[str, memoryview]]:
    """Yield `(chunk_id, payload)` pairs from a chunked M2 file with forward 4-byte ASCII chunk IDs.

    Args:
        data: Raw bytes of the chunked M2 file.

    Yields:
        Tuples `(chunk_id, payload)` in file order, where `chunk_id` is decoded directly without reversal.

    Raises:
        FormatError: If a chunk header is truncated or a chunk payload extends past the end of `data`.
    """
    view = memoryview(data)
    position = 0
    while position < len(view):
        if position + _CHUNK_HEADER.size > len(view):
            raise FormatError("M2 chunk header is truncated")
        raw_id, size = _CHUNK_HEADER.unpack_from(view, position)
        start = position + _CHUNK_HEADER.size
        end = start + size
        if end > len(view):
            raise FormatError("M2 chunk runs past the end of the file")
        yield raw_id.decode("ascii", errors="replace"), view[start:end]
        position = end


def parse_obj0_mddf(data: bytes | memoryview) -> list[MddfEntry]:
    """Parse M2 doodad placements from an `_obj0.adt` file (`MDDF` and optional `MMDX`/`MMID`).

    Args:
        data: Raw bytes of the `_obj0.adt` file.

    Returns:
        List of `MddfEntry` records in file order (empty list when `MDDF` is absent or empty).

    Raises:
        FormatError: If chunk framing is malformed, `MDDF` length is not a multiple of 36 bytes, or a legacy
            placement lacks valid `MMID`/`MMDX` string-table entries.
    """
    mmdx: memoryview | None = None
    mmid: memoryview | None = None
    mddf_payloads: list[memoryview] = []

    for chunk_id, payload in iter_chunks(data):
        if chunk_id == "MMDX":
            mmdx = payload
        elif chunk_id == "MMID":
            mmid = payload
        elif chunk_id == "MDDF":
            mddf_payloads.append(payload)

    if not mddf_payloads:
        return []

    entries: list[MddfEntry] = []
    for mddf in mddf_payloads:
        if len(mddf) % MDDF_ENTRY_SIZE != 0:
            raise FormatError(f"MDDF payload is {len(mddf)} bytes, expected a multiple of {MDDF_ENTRY_SIZE}")
        count = len(mddf) // MDDF_ENTRY_SIZE
        for idx in range(count):
            name_id, unique_id, px, py, pz, rx, ry, rz, raw_scale, flags = _MDDF_ENTRY.unpack_from(
                mddf, idx * MDDF_ENTRY_SIZE
            )
            if flags & MDDF_FLAG_USE_FILEDATAID:
                file_data_id: int | None = name_id
                name_path: str | None = None
            else:
                if mmid is None or mmdx is None:
                    raise FormatError("MDDF placement without mddf_use_filedataid (0x0040) requires MMID and MMDX")
                mmid_off = name_id * _U32.size
                if mmid_off + _U32.size > len(mmid):
                    raise FormatError(f"MDDF name_id {name_id} exceeds MMID entries ({len(mmid) // _U32.size})")
                (str_offset,) = _U32.unpack_from(mmid, mmid_off)
                file_data_id = None
                name_path = _read_c_string(mmdx, str_offset, "MMDX").replace("\\", "/")

            entries.append(
                MddfEntry(
                    file_data_id=file_data_id,
                    name_path=name_path,
                    unique_id=unique_id,
                    position=(px, py, pz),
                    rotation_deg=(rx, ry, rz),
                    scale=(raw_scale / 1024.0) if raw_scale else 1.0,
                    flags=flags,
                )
            )
    return entries


def _unpack_u32_tuple(payload: memoryview, chunk_name: str) -> tuple[int, ...]:
    """Unpack a chunk payload consisting of little-endian `uint32` values into a tuple.

    Args:
        payload: Raw chunk payload bytes.
        chunk_name: Chunk identifier used in error messages.

    Returns:
        Tuple of decoded `uint32` integers.

    Raises:
        FormatError: If `len(payload)` is not a multiple of 4 bytes.
    """
    if len(payload) % _U32.size != 0:
        raise FormatError(f"{chunk_name} chunk is {len(payload)} bytes, expected a multiple of 4")
    if len(payload) == 0:
        return ()
    count = len(payload) // _U32.size
    return Struct(f"<{count}I").unpack_from(payload, 0)


def parse_m2(data: bytes | memoryview) -> M2Header:
    """Parse a chunked M2 (`MD21`/`SFID`/`TXID`/`LDV1`) or legacy raw `MD20` model file.

    Args:
        data: Raw bytes of the `.m2` file.

    Returns:
        Parsed `M2Header` containing local vertices, primary UVs, `tex_lookup`, `SFID`, `TXID`, `has_ldv1`,
        `bounding_box`, and `materials_blending_modes`.

    Raises:
        FormatError: If chunk framing is malformed, `MD21`/`MD20` is missing or truncated, `SFID`/`TXID` lengths are
            invalid, or `MD20` vertex/material/lookup arrays extend past the `MD20` payload.
    """
    view = memoryview(data)
    if len(view) < 4:
        raise FormatError(f"M2 file is {len(view)} bytes, expected at least 4")

    md20: memoryview | None = None
    skin_fdids: tuple[int, ...] = ()
    texture_fdids: tuple[int, ...] = ()
    has_ldv1 = False

    if bytes(view[:4]) == b"MD20":
        md20 = view
    else:
        for chunk_id, payload in iter_m2_chunks(view):
            if chunk_id == "MD21" and md20 is None:
                md20 = payload
            elif chunk_id == "SFID":
                skin_fdids = _unpack_u32_tuple(payload, "SFID")
            elif chunk_id == "TXID":
                texture_fdids = _unpack_u32_tuple(payload, "TXID")
            elif chunk_id == "LDV1":
                has_ldv1 = True

    if md20 is None:
        raise FormatError("M2 file has no MD21 or MD20 header")
    if len(md20) < M2_HEADER_MIN_SIZE:
        raise FormatError(f"MD20 header is {len(md20)} bytes, expected at least {M2_HEADER_MIN_SIZE}")
    if bytes(md20[:4]) != b"MD20":
        raise FormatError(f"Expected MD20 magic inside M2 header, got {bytes(md20[:4])!r}")

    n_vertices, ofs_vertices = _PAIR_U32.unpack_from(md20, 0x3C)
    n_materials, ofs_materials = _PAIR_U32.unpack_from(md20, 0x70)
    n_tex_lookup, ofs_tex_lookup = _PAIR_U32.unpack_from(md20, 0x80)
    bmin_x, bmin_y, bmin_z, bmax_x, bmax_y, bmax_z = _BBOX.unpack_from(md20, 0xA0)

    if n_vertices == 0:
        vertices = np.zeros((0, 3), dtype=np.float32)
        uvs = np.zeros((0, 2), dtype=np.float32)
    else:
        verts_end = ofs_vertices + n_vertices * M2_VERTEX_SIZE
        if verts_end > len(md20):
            raise FormatError(
                f"MD20 vertices [{ofs_vertices}, {verts_end}) exceed MD20 payload size ({len(md20)})"
            )
        raw_verts = np.frombuffer(
            md20,
            dtype=np.uint8,
            count=n_vertices * M2_VERTEX_SIZE,
            offset=ofs_vertices,
        ).reshape(n_vertices, M2_VERTEX_SIZE)
        vertices = raw_verts[:, 0:12].view("<f4").reshape(n_vertices, 3).astype(np.float32, copy=True)
        uvs = raw_verts[:, 32:40].view("<f4").reshape(n_vertices, 2).astype(np.float32, copy=True)

    if n_materials == 0:
        materials_blending_modes: tuple[int, ...] = ()
    else:
        materials_end = ofs_materials + n_materials * M2_MATERIAL_SIZE
        if materials_end > len(md20):
            raise FormatError(
                f"MD20 materials [{ofs_materials}, {materials_end}) exceed MD20 payload size ({len(md20)})"
            )
        materials_blending_modes = Struct(f"<{n_materials * 2}H").unpack_from(md20, ofs_materials)[1::2]

    if n_tex_lookup == 0:
        tex_lookup: tuple[int, ...] = ()
    else:
        lookup_end = ofs_tex_lookup + n_tex_lookup * 2
        if lookup_end > len(md20):
            raise FormatError(
                f"MD20 tex_lookup [{ofs_tex_lookup}, {lookup_end}) exceed MD20 payload size ({len(md20)})"
            )
        tex_lookup = Struct(f"<{n_tex_lookup}H").unpack_from(md20, ofs_tex_lookup)

    return M2Header(
        vertices=vertices,
        uvs=uvs,
        tex_lookup=tex_lookup,
        skin_fdids=skin_fdids,
        texture_fdids=texture_fdids,
        has_ldv1=has_ldv1,
        bounding_box=((bmin_x, bmin_y, bmin_z), (bmax_x, bmax_y, bmax_z)),
        materials_blending_modes=materials_blending_modes,
    )


def _resolve_batch_texture_fdid(m2: M2Header, texture_combo_index: int) -> int:
    """Resolve a batch `textureComboIndex` through `tex_lookup` into `texture_fdids`.

    Args:
        m2: Parsed `M2Header` providing `tex_lookup` and `texture_fdids`.
        texture_combo_index: Index into `m2.tex_lookup` from `M2Batch`.

    Returns:
        Non-zero diffuse texture FileDataID, or `0` if any index is out of range.
    """
    if texture_combo_index < 0 or texture_combo_index >= len(m2.tex_lookup):
        return 0
    tex_index = m2.tex_lookup[texture_combo_index]
    if tex_index < 0 or tex_index >= len(m2.texture_fdids):
        return 0
    return m2.texture_fdids[tex_index]


def parse_skin(
    skin_bytes: bytes | memoryview,
    m2: M2Header,
    *,
    is_lod_skin: bool = False,
) -> M2SkinMesh:
    """Parse an M2 `.skin` file into triangle vertex indices and diffuse texture FileDataIDs.

    Resolves local skin vertex indices through `skin_vertices[skin_indices] + vertex_base`, where
    `vertex_base = bone_count_max` when `m2.has_ldv1 and is_lod_skin` and `0` otherwise. When multiple batches
    reference the same `M2SkinSection`, the submesh is emitted once using the first diffuse batch with
    `texture_fdid > 0` (avoiding duplicate geometry from multi-pass glow or environment layers).

    Args:
        skin_bytes: Raw bytes of the `.skin` file.
        m2: Parent `M2Header` providing `vertices`, `tex_lookup`, `texture_fdids`, `has_ldv1`, and
            `materials_blending_modes`.
        is_lod_skin: True when parsing a secondary LOD skin (`SFID[1:]`) so `boneCountMax` offsets into `m2.vertices`.

    Returns:
        `M2SkinMesh` containing resolved triangles `(M, 3)` `uint32`, per-triangle texture FileDataIDs `(M,)` `uint32`,
        `bone_count_max`, and `alpha_texture_fdids`.

    Raises:
        FormatError: If the `SKIN` header is missing/truncated, buffer offsets exceed `skin_bytes`, batch submesh
            indices or triangle index ranges are invalid, or resolved vertices exceed `len(m2.vertices)`.
    """
    view = memoryview(skin_bytes)
    if len(view) < SKIN_HEADER_SIZE:
        raise FormatError(f"SKIN file is {len(view)} bytes, expected at least {SKIN_HEADER_SIZE}")
    if bytes(view[:4]) != b"SKIN":
        raise FormatError(f"Expected SKIN magic, got {bytes(view[:4])!r}")

    (
        n_verts,
        ofs_verts,
        n_indices,
        ofs_indices,
        _n_bones,
        _ofs_bones,
        n_submeshes,
        ofs_submeshes,
        n_batches,
        ofs_batches,
        bone_count_max,
    ) = _SKIN_HEADER.unpack_from(view, 4)

    if n_verts == 0 or n_indices == 0 or n_submeshes == 0 or n_batches == 0:
        return M2SkinMesh(
            triangles=np.zeros((0, 3), dtype=np.uint32),
            triangle_texture_fdids=np.zeros(0, dtype=np.uint32),
            bone_count_max=bone_count_max,
        )

    verts_end = ofs_verts + n_verts * 2
    indices_end = ofs_indices + n_indices * 2
    submeshes_end = ofs_submeshes + n_submeshes * M2_SKIN_SECTION_SIZE
    batches_end = ofs_batches + n_batches * M2_BATCH_SIZE
    for label, end in (
        ("vertices", verts_end),
        ("indices", indices_end),
        ("submeshes", submeshes_end),
        ("batches", batches_end),
    ):
        if end > len(view):
            raise FormatError(f"SKIN {label} end {end} exceeds file size ({len(view)})")

    skin_vertices = np.frombuffer(view, dtype="<u2", count=n_verts, offset=ofs_verts).astype(np.uint32)
    skin_indices = np.frombuffer(view, dtype="<u2", count=n_indices, offset=ofs_indices).astype(np.uint32)

    submesh_ranges: list[tuple[int, int]] = []
    large_index_buffer = len(skin_indices) > 65535
    for idx in range(n_submeshes):
        sub_vals = _SKIN_SECTION.unpack_from(view, ofs_submeshes + idx * M2_SKIN_SECTION_SIZE)
        level = sub_vals[1]
        start_tri = sub_vals[4] + (level << 16 if large_index_buffer else 0)
        n_tri_indices = sub_vals[5]
        submesh_ranges.append((start_tri, n_tri_indices))

    selected_by_submesh: dict[int, int] = {}
    alpha_tex_fdids: set[int] = set()
    for idx in range(n_batches):
        bat_vals = _M2_BATCH.unpack_from(view, ofs_batches + idx * M2_BATCH_SIZE)
        sub_idx = bat_vals[3]
        mat_idx = bat_vals[6]
        tex_combo_idx = bat_vals[9]
        if sub_idx >= n_submeshes:
            raise FormatError(f"SKIN batch {idx} references submesh {sub_idx} >= n_submeshes ({n_submeshes})")
        tex_fdid = _resolve_batch_texture_fdid(m2, tex_combo_idx)
        if (
            tex_fdid > 0
            and mat_idx < len(m2.materials_blending_modes)
            and m2.materials_blending_modes[mat_idx] >= 1
        ):
            alpha_tex_fdids.add(tex_fdid)
        if sub_idx not in selected_by_submesh:
            selected_by_submesh[sub_idx] = tex_fdid
        elif selected_by_submesh[sub_idx] == 0 and tex_fdid > 0:
            selected_by_submesh[sub_idx] = tex_fdid

    vertex_base = bone_count_max if (m2.has_ldv1 and is_lod_skin) else 0
    tri_chunks: list[NDArray[np.uint32]] = []
    fdid_chunks: list[NDArray[np.uint32]] = []
    vertex_limit = len(m2.vertices)

    for sub_idx, tex_fdid in selected_by_submesh.items():
        start_idx, n_tri_indices = submesh_ranges[sub_idx]
        if n_tri_indices == 0:
            continue
        if n_tri_indices % 3 != 0 or start_idx + n_tri_indices > len(skin_indices):
            raise FormatError(
                f"SKIN submesh {sub_idx} range [{start_idx}, {start_idx + n_tri_indices}) "
                f"invalid for {len(skin_indices)} indices"
            )
        idx_slice = skin_indices[start_idx : start_idx + n_tri_indices]
        if int(idx_slice.max()) >= len(skin_vertices):
            raise FormatError(
                f"SKIN submesh {sub_idx} references skin vertex {int(idx_slice.max())} "
                f"with only {len(skin_vertices)} skin vertices"
            )
        global_indices = skin_vertices[idx_slice] + np.uint32(vertex_base)
        if vertex_limit == 0 or int(global_indices.max()) >= vertex_limit:
            raise FormatError(
                f"SKIN submesh {sub_idx} resolves vertex {int(global_indices.max())} "
                f"with only {vertex_limit} M2 vertices (vertex_base={vertex_base})"
            )
        tri_chunks.append(global_indices.reshape(-1, 3))
        fdid_chunks.append(np.full(n_tri_indices // 3, tex_fdid, dtype=np.uint32))

    alpha_fdids = frozenset(alpha_tex_fdids)
    if not tri_chunks:
        return M2SkinMesh(
            triangles=np.zeros((0, 3), dtype=np.uint32),
            triangle_texture_fdids=np.zeros(0, dtype=np.uint32),
            bone_count_max=bone_count_max,
            alpha_texture_fdids=alpha_fdids,
        )

    return M2SkinMesh(
        triangles=np.concatenate(tri_chunks, axis=0),
        triangle_texture_fdids=np.concatenate(fdid_chunks, axis=0),
        bone_count_max=bone_count_max,
        alpha_texture_fdids=alpha_fdids,
    )


def mddf_to_world_coords(
    entry: MddfEntry,
    vertices: NDArray[np.float32],
) -> tuple[NDArray[np.float32], NDArray[np.float32], NDArray[np.float32]]:
    """Transform local M2 vertices into map-local ADT coordinates and yard elevations.

    Applies the same coordinate transform verified for `modf_to_world_coords`: local M2 `(lx, ly, lz)` (`+Z` up) is
    scaled by `entry.scale`, swizzled to `(ly, lz, lx)` in `MDDF` space (`X` East, `Y` Up, `Z` South), rotated by
    `Ry(ry) @ Rx(rx) @ Rz(rz)`, translated by `entry.position`, and divided horizontally by `ADT_SIZE_YARDS`
    (`1600 / 3`).

    Args:
        entry: `MDDF` placement record providing position, Euler angles, and uniform scale.
        vertices: Local M2 vertices as `(N, 3)` `float32` array.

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
