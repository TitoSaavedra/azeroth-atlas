"""Unit tests for `wowread.m2` using synthetic binary chunks only (no game files)."""

from __future__ import annotations

import math
import struct

import numpy as np
import pytest
from builders import wdt_chunk

from wowread.errors import FormatError
from wowread.m2 import (
    M2_BATCH_SIZE,
    M2_SKIN_SECTION_SIZE,
    M2_VERTEX_SIZE,
    MDDF_FLAG_USE_FILEDATAID,
    MddfEntry,
    iter_m2_chunks,
    mddf_to_world_coords,
    parse_m2,
    parse_obj0_mddf,
    parse_skin,
)
from wowread.wmo import ADT_SIZE_YARDS, MODF_FLAG_USE_FILEDATAID, ModfEntry, modf_to_world_coords


def _m2_chunk(chunk_id: str, payload: bytes) -> bytes:
    """Pack a forward-ID chunk (`<4sI` + payload) as used by modern M2 files."""
    return chunk_id.encode("ascii") + len(payload).to_bytes(4, "little") + payload


def _pack_mddf_entry(
    *,
    name_id: int,
    unique_id: int,
    position: tuple[float, float, float],
    rotation: tuple[float, float, float] = (0.0, 0.0, 0.0),
    raw_scale: int = 1024,
    flags: int = MDDF_FLAG_USE_FILEDATAID,
) -> bytes:
    """Pack one 36-byte `MDDF` placement record."""
    return struct.pack("<II3f3fHH", name_id, unique_id, *position, *rotation, raw_scale, flags)


def _pack_m2_vertex(pos: tuple[float, float, float], uv1: tuple[float, float]) -> bytes:
    """Pack one 48-byte `M2Vertex` record with `pos` at `0..12` and `uv1` at `32..40`."""
    buf = bytearray(M2_VERTEX_SIZE)
    struct.pack_into("<3f", buf, 0, *pos)
    struct.pack_into("<2f", buf, 32, *uv1)
    return bytes(buf)


def _pack_md20(
    vertices: list[tuple[tuple[float, float, float], tuple[float, float]]],
    tex_lookup: tuple[int, ...] = (0,),
    bbox: tuple[float, float, float, float, float, float] = (-1.0, -2.0, -3.0, 1.0, 2.0, 3.0),
    materials: tuple[tuple[int, int], ...] = (),
) -> bytes:
    """Build a synthetic `MD20` header + vertex buffer + `tex_lookup` + optional `materials` array."""
    header_size = 0xC0
    ofs_vertices = header_size
    vert_bytes = b"".join(_pack_m2_vertex(pos, uv) for pos, uv in vertices)
    ofs_tex_lookup = ofs_vertices + len(vert_bytes)
    lookup_bytes = struct.pack(f"<{len(tex_lookup)}H", *tex_lookup) if tex_lookup else b""
    ofs_materials = ofs_tex_lookup + len(lookup_bytes)
    mat_bytes = b"".join(struct.pack("<2H", flags, blend) for flags, blend in materials)

    header = bytearray(header_size)
    header[0:4] = b"MD20"
    struct.pack_into("<I", header, 0x04, 274)
    struct.pack_into("<2I", header, 0x3C, len(vertices), ofs_vertices if vertices else 0)
    struct.pack_into("<2I", header, 0x70, len(materials), ofs_materials if materials else 0)
    struct.pack_into("<2I", header, 0x80, len(tex_lookup), ofs_tex_lookup if tex_lookup else 0)
    struct.pack_into("<6f", header, 0xA0, *bbox)
    return bytes(header) + vert_bytes + lookup_bytes + mat_bytes


def _pack_skin(
    *,
    skin_vertices: tuple[int, ...],
    skin_indices: tuple[int, ...],
    submeshes: list[tuple[int, int]],
    batches: list[tuple[int, int] | tuple[int, int, int]],
    bone_count_max: int = 0,
) -> bytes:
    """Build a synthetic `.skin` binary payload from `(start_tri, n_tri_indices)` and `(sub_idx, tex_combo[, mat_idx])`."""
    header_size = 48
    ofs_verts = header_size
    verts_bytes = struct.pack(f"<{len(skin_vertices)}H", *skin_vertices) if skin_vertices else b""
    ofs_indices = ofs_verts + len(verts_bytes)
    indices_bytes = struct.pack(f"<{len(skin_indices)}H", *skin_indices) if skin_indices else b""
    ofs_submeshes = ofs_indices + len(indices_bytes)
    submesh_bytes = b"".join(
        struct.pack("<10H7f", idx, 0, 0, 0, start_tri, n_tri, 0, 0, 0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0)
        for idx, (start_tri, n_tri) in enumerate(submeshes)
    )
    ofs_batches = ofs_submeshes + len(submesh_bytes)
    batch_chunks: list[bytes] = []
    for batch in batches:
        sub_idx = batch[0]
        tex_combo = batch[1]
        mat_idx = batch[2] if len(batch) > 2 else 0
        batch_chunks.append(struct.pack("<Bb11H", 16, 0, 0, sub_idx, 0, 0, mat_idx, 0, 1, tex_combo, 0, 0, 0))
    batch_bytes = b"".join(batch_chunks)
    assert len(submesh_bytes) == len(submeshes) * M2_SKIN_SECTION_SIZE
    assert len(batch_bytes) == len(batches) * M2_BATCH_SIZE

    header = struct.pack(
        "<4s11I",
        b"SKIN",
        len(skin_vertices),
        ofs_verts,
        len(skin_indices),
        ofs_indices,
        0,
        0,
        len(submeshes),
        ofs_submeshes,
        len(batches),
        ofs_batches,
        bone_count_max,
    )
    return header + verts_bytes + indices_bytes + submesh_bytes + batch_bytes


def test_parse_obj0_mddf_filedataid_and_scale_defaults() -> None:
    mddf = _pack_mddf_entry(
        name_id=7549691,
        unique_id=1001,
        position=(100.0, 25.5, 200.0),
        rotation=(1.0, 90.0, 2.0),
        raw_scale=0,
        flags=MDDF_FLAG_USE_FILEDATAID,
    ) + _pack_mddf_entry(
        name_id=201936,
        unique_id=1002,
        position=(150.0, 30.0, 250.0),
        rotation=(0.0, 45.0, 0.0),
        raw_scale=2048,
        flags=MDDF_FLAG_USE_FILEDATAID | 0x0001,
    )
    data = wdt_chunk("MVER", struct.pack("<I", 18)) + wdt_chunk("MDDF", mddf)
    entries = parse_obj0_mddf(data)

    assert len(entries) == 2
    assert entries[0] == MddfEntry(
        file_data_id=7549691,
        name_path=None,
        unique_id=1001,
        position=(100.0, 25.5, 200.0),
        rotation_deg=(1.0, 90.0, 2.0),
        scale=1.0,
        flags=MDDF_FLAG_USE_FILEDATAID,
    )
    assert entries[1].file_data_id == 201936
    assert entries[1].scale == pytest.approx(2.0)


def test_parse_obj0_mddf_mmdx_mmid_fallback_and_errors() -> None:
    mmdx = b"World\\Kalimdor\\Orgrimmar\\Hut.m2\x00World\\Elwynn\\Tree.m2\x00"
    second_offset = len(b"World\\Kalimdor\\Orgrimmar\\Hut.m2\x00")
    mmid = struct.pack("<2I", 0, second_offset)
    mddf = _pack_mddf_entry(
        name_id=1,
        unique_id=55,
        position=(10.0, 20.0, 30.0),
        raw_scale=512,
        flags=0,
    )
    data = wdt_chunk("MMDX", mmdx) + wdt_chunk("MMID", mmid) + wdt_chunk("MDDF", mddf)
    entries = parse_obj0_mddf(data)

    assert len(entries) == 1
    assert entries[0].file_data_id is None
    assert entries[0].name_path == "World/Elwynn/Tree.m2"
    assert entries[0].scale == pytest.approx(0.5)

    assert parse_obj0_mddf(wdt_chunk("MVER", struct.pack("<I", 18))) == []

    with pytest.raises(FormatError, match="multiple of 36"):
        parse_obj0_mddf(wdt_chunk("MDDF", b"\x00" * 10))
    with pytest.raises(FormatError, match="MMID and MMDX"):
        parse_obj0_mddf(wdt_chunk("MDDF", mddf))


def test_iter_m2_chunks_forward_ids_and_truncation() -> None:
    blob = _m2_chunk("MD21", b"abc") + _m2_chunk("SFID", b"\x01\x00\x00\x00")
    chunks = list(iter_m2_chunks(blob))
    assert [(cid, bytes(payload)) for cid, payload in chunks] == [
        ("MD21", b"abc"),
        ("SFID", b"\x01\x00\x00\x00"),
    ]

    with pytest.raises(FormatError, match="truncated"):
        list(iter_m2_chunks(b"MD21"))
    with pytest.raises(FormatError, match="past the end"):
        list(iter_m2_chunks(b"MD21" + (99).to_bytes(4, "little") + b"abc"))


def test_parse_m2_chunked_and_legacy_md20() -> None:
    verts = [
        ((1.0, 2.0, 3.0), (0.25, 0.75)),
        ((4.0, 5.0, 6.0), (0.5, 0.5)),
        ((7.0, 8.0, 9.0), (1.0, 0.0)),
    ]
    md20 = _pack_md20(verts, tex_lookup=(2, 0), bbox=(-1.0, -2.0, -3.0, 7.0, 8.0, 9.0))
    chunked = (
        _m2_chunk("MD21", md20)
        + _m2_chunk("LDV1", b"\x00" * 16)
        + _m2_chunk("SFID", struct.pack("<2I", 9001, 9002))
        + _m2_chunk("TXID", struct.pack("<3I", 3001, 0, 3002))
    )

    parsed = parse_m2(chunked)
    assert parsed.has_ldv1 is True
    assert parsed.skin_fdids == (9001, 9002)
    assert parsed.texture_fdids == (3001, 0, 3002)
    assert parsed.tex_lookup == (2, 0)
    assert parsed.bounding_box == ((-1.0, -2.0, -3.0), (7.0, 8.0, 9.0))
    np.testing.assert_allclose(parsed.vertices, [[1, 2, 3], [4, 5, 6], [7, 8, 9]], atol=1e-6)
    np.testing.assert_allclose(parsed.uvs, [[0.25, 0.75], [0.5, 0.5], [1.0, 0.0]], atol=1e-6)

    legacy = parse_m2(md20)
    assert legacy.has_ldv1 is False
    assert legacy.skin_fdids == ()
    assert legacy.texture_fdids == ()
    assert legacy.tex_lookup == (2, 0)
    np.testing.assert_allclose(legacy.vertices, parsed.vertices, atol=1e-6)

    with pytest.raises(FormatError, match="MD21 or MD20"):
        parse_m2(_m2_chunk("SFID", struct.pack("<I", 123)))


def test_parse_skin_ldv1_bone_count_max_and_batch_dedup() -> None:
    verts = [((float(i), 0.0, 0.0), (0.0, 0.0)) for i in range(6)]
    md20 = _pack_md20(verts, tex_lookup=(0, 1, 99))
    m2_ldv1 = parse_m2(
        _m2_chunk("MD21", md20)
        + _m2_chunk("LDV1", b"\x00" * 16)
        + _m2_chunk("TXID", struct.pack("<2I", 5001, 5002))
    )
    m2_no_ldv1 = parse_m2(
        _m2_chunk("MD21", md20) + _m2_chunk("TXID", struct.pack("<2I", 5001, 5002))
    )

    # Submesh 0 has 1 triangle (indices 0..2), Submesh 1 has 1 triangle (indices 3..5).
    # Batches:
    # - submesh 0 referenced twice: first with out-of-range texCombo=2 (-> 0), then diffuse texCombo=1 (-> 5002),
    #   then glow layer texCombo=0 (-> 5001) -> must emit submesh 0 ONCE with 5002!
    # - submesh 1 referenced once with texCombo=0 (-> 5001).
    skin_bytes = _pack_skin(
        skin_vertices=(0, 1, 2),
        skin_indices=(0, 1, 2, 2, 1, 0),
        submeshes=[(0, 3), (3, 3)],
        batches=[(0, 2), (0, 1), (0, 0), (1, 0)],
        bone_count_max=3,
    )

    # LOD skin with LDV1 adds bone_count_max=3 to skin_vertices -> resolves vertices 3, 4, 5
    lod_mesh = parse_skin(skin_bytes, m2_ldv1, is_lod_skin=True)
    assert lod_mesh.bone_count_max == 3
    assert lod_mesh.triangles.tolist() == [[3, 4, 5], [5, 4, 3]]
    assert lod_mesh.triangle_texture_fdids.tolist() == [5002, 5001]

    # LOD0 skin or M2 without LDV1 uses vertex_base=0 even when bone_count_max=3
    base_mesh = parse_skin(skin_bytes, m2_ldv1, is_lod_skin=False)
    assert base_mesh.triangles.tolist() == [[0, 1, 2], [2, 1, 0]]
    no_ldv1_mesh = parse_skin(skin_bytes, m2_no_ldv1, is_lod_skin=True)
    assert no_ldv1_mesh.triangles.tolist() == [[0, 1, 2], [2, 1, 0]]

    # Out-of-bounds vertex_base raises FormatError so buildings.py can fall back to LOD0
    bad_skin = _pack_skin(
        skin_vertices=(0, 1, 2),
        skin_indices=(0, 1, 2),
        submeshes=[(0, 3)],
        batches=[(0, 0)],
        bone_count_max=4,
    )
    with pytest.raises(FormatError, match="only 6 M2 vertices"):
        parse_skin(bad_skin, m2_ldv1, is_lod_skin=True)

    empty_skin = _pack_skin(skin_vertices=(), skin_indices=(), submeshes=[], batches=[], bone_count_max=0)
    empty_mesh = parse_skin(empty_skin, m2_ldv1)
    assert len(empty_mesh.triangles) == 0
    assert len(empty_mesh.triangle_texture_fdids) == 0


def test_mddf_to_world_coords_matches_modf_swizzle_rotation_and_scale() -> None:
    mddf_entry = MddfEntry(
        file_data_id=201936,
        name_path=None,
        unique_id=42,
        position=(1000.0, 250.0, 2000.0),
        rotation_deg=(15.0, 90.0, -30.0),
        scale=1.5,
        flags=MDDF_FLAG_USE_FILEDATAID,
    )
    modf_entry = ModfEntry(
        file_data_id=201936,
        name_path=None,
        unique_id=42,
        position=(1000.0, 250.0, 2000.0),
        rotation_deg=(15.0, 90.0, -30.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        scale=1.5,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    local_verts = np.array([[2.0, -3.0, 5.0], [0.0, 4.0, 1.0]], dtype=np.float32)

    m2_ax, m2_ay, m2_z = mddf_to_world_coords(mddf_entry, local_verts)
    wmo_ax, wmo_ay, wmo_z = modf_to_world_coords(modf_entry, local_verts)

    np.testing.assert_allclose(m2_ax, wmo_ax, atol=1e-6)
    np.testing.assert_allclose(m2_ay, wmo_ay, atol=1e-6)
    np.testing.assert_allclose(m2_z, wmo_z, atol=1e-6)

    # Also verify pure 90-deg yaw on unit +X local vector -> +Y South after swizzle & Ry(90)
    yaw_entry = MddfEntry(
        file_data_id=1,
        name_path=None,
        unique_id=1,
        position=(ADT_SIZE_YARDS * 10.0, 50.0, ADT_SIZE_YARDS * 20.0),
        rotation_deg=(0.0, 90.0, 0.0),
        scale=2.0,
        flags=MDDF_FLAG_USE_FILEDATAID,
    )
    ax, ay, zy = mddf_to_world_coords(yaw_entry, np.array([[1.0, 0.0, 5.0]], dtype=np.float32))
    assert ax[0] == pytest.approx(10.0 + (2.0 * math.sin(math.pi / 2.0)) / ADT_SIZE_YARDS, rel=1e-5)
    assert ay[0] == pytest.approx(20.0, abs=1e-5)
    assert zy[0] == pytest.approx(60.0, abs=1e-5)

    empty_ax, empty_ay, empty_z = mddf_to_world_coords(yaw_entry, np.zeros((0, 3), dtype=np.float32))
    assert len(empty_ax) == len(empty_ay) == len(empty_z) == 0

    with pytest.raises(ValueError, match="shape"):
        mddf_to_world_coords(yaw_entry, np.zeros((3, 2), dtype=np.float32))


def test_parse_m2_materials_blending_modes_and_skin_alpha_textures() -> None:
    verts = [((float(i), 0.0, 0.0), (0.0, 0.0)) for i in range(6)]
    md20 = _pack_md20(
        verts,
        tex_lookup=(0, 1, 2),
        materials=((0, 0), (4, 1), (0, 2)),
    )
    m2 = parse_m2(_m2_chunk("MD21", md20) + _m2_chunk("TXID", struct.pack("<3I", 6001, 6002, 6003)))
    assert m2.materials_blending_modes == (0, 1, 2)

    skin_bytes = _pack_skin(
        skin_vertices=(0, 1, 2, 3, 4, 5),
        skin_indices=(0, 1, 2, 3, 4, 5),
        submeshes=[(0, 3), (3, 3)],
        batches=[
            (0, 0, 0),   # submesh 0, mat 0 (Opaque) -> tex 6001
            (1, 1, 1),   # submesh 1, mat 1 (AlphaKey) -> tex 6002
            (1, 99, 2),  # submesh 1, mat 2 (Alpha), out-of-range texCombo (-> 0) ignored
            (1, 2, 2),   # submesh 1, mat 2 (Alpha) -> tex 6003
        ],
    )
    mesh = parse_skin(skin_bytes, m2)
    assert mesh.triangle_texture_fdids.tolist() == [6001, 6002]
    assert mesh.alpha_texture_fdids == frozenset({6002, 6003})

    # Truncated materials table raises FormatError
    bad_md20 = bytearray(md20)
    struct.pack_into("<2I", bad_md20, 0x70, 5, len(bad_md20) - 4)
    with pytest.raises(FormatError, match="MD20 materials"):
        parse_m2(_m2_chunk("MD21", bytes(bad_md20)))
