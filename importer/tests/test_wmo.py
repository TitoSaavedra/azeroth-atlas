"""Unit tests for `wowread.wmo` using synthetic binary chunks only (no game files)."""

from __future__ import annotations

import math
import struct

import numpy as np
import pytest
from builders import wdt_chunk

from wowread.errors import FormatError
from wowread.wmo import (
    ADT_SIZE_YARDS,
    LIQUID_CELL_YARDS,
    MODF_FLAG_USE_FILEDATAID,
    MOGP_LIQUID_TYPE_OFFSET,
    WMO_GROUP_FLAG_EXTERIOR,
    ModfEntry,
    WmoLiquidMesh,
    modf_to_world_coords,
    parse_obj0_modf,
    parse_wmo_group,
    parse_wmo_root,
)


def _pack_modf_entry(
    *,
    name_id: int,
    unique_id: int,
    position: tuple[float, float, float],
    rotation: tuple[float, float, float] = (0.0, 0.0, 0.0),
    bounds_min: tuple[float, float, float] = (0.0, 0.0, 0.0),
    bounds_max: tuple[float, float, float] = (1.0, 1.0, 1.0),
    flags: int = MODF_FLAG_USE_FILEDATAID,
    doodad_set: int = 0,
    name_set: int = 0,
    raw_scale: int = 1024,
) -> bytes:
    """Pack a single 64-byte `MODF` record."""
    return struct.pack(
        "<II12f4H",
        name_id,
        unique_id,
        *position,
        *rotation,
        *bounds_min,
        *bounds_max,
        flags,
        doodad_set,
        name_set,
        raw_scale,
    )


def _pack_mohd(
    *,
    num_textures: int = 2,
    num_groups: int = 2,
    num_portals: int = 1,
    wmo_id: int = 42,
    bounds_min: tuple[float, float, float] = (-10.0, -10.0, 0.0),
    bounds_max: tuple[float, float, float] = (10.0, 10.0, 20.0),
    flags: int = 0x041F,
    num_lod: int = 4,
) -> bytes:
    """Pack a 64-byte `MOHD` payload."""
    counts = struct.pack("<9I", num_textures, num_groups, num_portals, 0, 0, 0, 0, 0, wmo_id)
    bounds = struct.pack("<6f2H", *bounds_min, *bounds_max, flags, num_lod)
    return counts + bounds


def _pack_momt_entry(*, texture_1: int, flags: int = 0, shader: int = 4, diffuse: int = 0xFFFFFFFF) -> bytes:
    """Pack a 64-byte `MOMT` material record."""
    fields = [flags, shader, 0, texture_1, 0, 0, 0, diffuse] + [0] * 8
    return struct.pack("<16I", *fields)


def _pack_mogi_entry(
    *,
    flags: int,
    bounds_min: tuple[float, float, float] = (-5.0, -5.0, 0.0),
    bounds_max: tuple[float, float, float] = (5.0, 5.0, 10.0),
    name_offset: int = -1,
) -> bytes:
    """Pack a 32-byte `MOGI` group metadata record."""
    return struct.pack("<I6fi", flags, *bounds_min, *bounds_max, name_offset)


def _pack_mogp(flags: int, subchunks: bytes, *, liquid_type: int = 0) -> bytes:
    """Wrap subchunks inside a `MOGP` chunk with a 68-byte header."""
    header = bytearray(68)
    struct.pack_into("<I", header, 8, flags)
    struct.pack_into("<I", header, MOGP_LIQUID_TYPE_OFFSET, liquid_type)
    return wdt_chunk("MVER", struct.pack("<I", 17)) + wdt_chunk("MOGP", bytes(header) + subchunks)


def _pack_mliq(
    *,
    xverts: int,
    yverts: int,
    base: tuple[float, float, float],
    heights: list[float],
    tile_flags: list[int],
    material_id: int = 0,
) -> bytes:
    """Pack a synthetic `MLIQ` subchunk payload."""
    xtiles = xverts - 1
    ytiles = yverts - 1
    assert len(heights) == xverts * yverts
    assert len(tile_flags) == xtiles * ytiles
    header = struct.pack("<IIII3fH", xverts, yverts, xtiles, ytiles, *base, material_id)
    verts = b"".join(struct.pack("<If", 0, h) for h in heights)
    return header + verts + bytes(tile_flags)


def test_parse_obj0_modf_fdid_and_scale_defaults() -> None:
    modf = _pack_modf_entry(
        name_id=7962574,
        unique_id=10047,
        position=(16000.0, 85.5, 25600.0),
        rotation=(0.0, 38.5, 0.0),
        flags=MODF_FLAG_USE_FILEDATAID | 0x0004,
        raw_scale=0,
    ) + _pack_modf_entry(
        name_id=106965,
        unique_id=64340,
        position=(17000.0, 70.0, 26000.0),
        rotation=(1.5, 224.5, -2.0),
        flags=MODF_FLAG_USE_FILEDATAID,
        raw_scale=2048,
    )
    obj0 = wdt_chunk("MVER", struct.pack("<I", 18)) + wdt_chunk("MODF", modf)

    entries = parse_obj0_modf(obj0)

    assert len(entries) == 2
    assert entries[0].file_data_id == 7962574
    assert entries[0].name_path is None
    assert entries[0].unique_id == 10047
    assert entries[0].position == pytest.approx((16000.0, 85.5, 25600.0))
    assert entries[0].rotation_deg == pytest.approx((0.0, 38.5, 0.0))
    assert entries[0].scale == pytest.approx(1.0)

    assert entries[1].file_data_id == 106965
    assert entries[1].scale == pytest.approx(2.0)


def test_parse_obj0_modf_mwmo_mwid_fallback() -> None:
    mwmo = b"World\\wmo\\Azeroth\\Buildings\\Stormwind\\Stormwind.wmo\x00World\\wmo\\Goldshire\\Inn.wmo\x00"
    second_offset = mwmo.index(b"World\\wmo\\Goldshire")
    mwid = struct.pack("<2I", 0, second_offset)
    modf = _pack_modf_entry(
        name_id=1,
        unique_id=500,
        position=(17000.0, 60.0, 26000.0),
        flags=0x0000,
        raw_scale=1024,
    )
    obj0 = wdt_chunk("MWMO", mwmo) + wdt_chunk("MWID", mwid) + wdt_chunk("MODF", modf)

    entries = parse_obj0_modf(obj0)

    assert len(entries) == 1
    assert entries[0].file_data_id is None
    assert entries[0].name_path == "World/wmo/Goldshire/Inn.wmo"


def test_parse_obj0_modf_empty_and_errors() -> None:
    assert parse_obj0_modf(wdt_chunk("MVER", struct.pack("<I", 18))) == []

    with pytest.raises(FormatError, match="multiple of 64"):
        parse_obj0_modf(wdt_chunk("MODF", bytes(10)))

    with pytest.raises(FormatError, match="requires MWID and MWMO"):
        parse_obj0_modf(
            wdt_chunk("MODF", _pack_modf_entry(name_id=0, unique_id=1, position=(0.0, 0.0, 0.0), flags=0))
        )


def test_parse_wmo_root_and_gfid_lod_fallback() -> None:
    mohd = _pack_mohd(num_textures=2, num_groups=2, num_lod=4)
    momt = _pack_momt_entry(texture_1=8180074) + _pack_momt_entry(texture_1=8180075)
    mogi = _pack_mogi_entry(flags=WMO_GROUP_FLAG_EXTERIOR | 0x0400) + _pack_mogi_entry(flags=0x2000)
    # 4 LODs x 2 groups: group 0 has LOD2=300, group 1 has LOD2=0 (must fall back to LOD0=102)
    gfid = struct.pack("<8I", 101, 102, 201, 202, 300, 0, 400, 0)
    data = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", mohd)
        + wdt_chunk("MOMT", momt)
        + wdt_chunk("MOGI", mogi)
        + wdt_chunk("GFID", gfid)
    )

    root = parse_wmo_root(data)

    assert root.num_textures == 2
    assert root.num_groups == 2
    assert root.num_lod == 4
    assert [m.texture_1 for m in root.materials] == [8180074, 8180075]
    assert all(m.texture_1_name is None for m in root.materials)
    assert root.groups[0].is_exterior is True
    assert root.groups[1].is_exterior is False

    assert root.group_fdid(0, preferred_lod=2) == 300
    assert root.group_fdid(1, preferred_lod=2) == 102
    assert root.group_fdid(0, preferred_lod=0) == 101

    with pytest.raises(IndexError):
        root.group_fdid(2)


def test_parse_wmo_root_motx_and_errors() -> None:
    motx = b"DUNGEONS\\TEXTURES\\WALL.BLP\x00"
    data = (
        wdt_chunk("MOHD", _pack_mohd(num_textures=1, num_groups=0, num_lod=0))
        + wdt_chunk("MOTX", motx)
        + wdt_chunk("MOMT", _pack_momt_entry(texture_1=0))
    )
    root = parse_wmo_root(data)
    assert root.materials[0].texture_1_name == "DUNGEONS/TEXTURES/WALL.BLP"

    with pytest.raises(FormatError, match="no MOHD"):
        parse_wmo_root(wdt_chunk("MVER", struct.pack("<I", 17)))

    with pytest.raises(FormatError, match="MOMT"):
        parse_wmo_root(wdt_chunk("MOHD", _pack_mohd()) + wdt_chunk("MOMT", bytes(10)))


def test_parse_wmo_group_mopy_filters_collision_faces() -> None:
    verts = struct.pack("<12f", 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)
    tris = struct.pack("<6H", 0, 1, 2, 0, 2, 3)
    # Tri 0: material 3 (kept); Tri 1: material 0xFF (collision-only, filtered)
    mopy = struct.pack("<4B", 0x20, 3, 0x04, 0xFF)
    data = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR | 0x0001,
        wdt_chunk("MOPY", mopy) + wdt_chunk("MOVI", tris) + wdt_chunk("MOVT", verts),
    )

    mesh = parse_wmo_group(data)

    assert mesh.is_exterior is True
    assert mesh.vertices.shape == (4, 3)
    assert mesh.vertices.dtype == np.float32
    assert mesh.uvs.shape == (4, 2)
    assert mesh.uvs.dtype == np.float32
    np.testing.assert_array_equal(mesh.uvs, np.zeros((4, 2), dtype=np.float32))
    assert mesh.triangles.tolist() == [[0, 1, 2]]
    assert mesh.triangles.dtype == np.uint32
    assert mesh.material_ids.tolist() == [3]
    assert mesh.material_ids.dtype == np.uint8


def test_parse_wmo_group_motv_first_chunk_and_short_padding() -> None:
    verts = struct.pack("<9f", 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0)
    tris = struct.pack("<3H", 0, 1, 2)
    mopy = struct.pack("<2B", 0x20, 0)
    # First MOTV has 2 vertices (shorter than 3 MOVT vertices -> 3rd vertex pads to (0, 0));
    # second MOTV must be ignored because MOMT.texture_1 uses the first MOTV layer.
    motv_first = struct.pack("<4f", 0.25, 0.75, 1.5, -0.5)
    motv_second = struct.pack("<6f", 9.0, 9.0, 9.0, 9.0, 9.0, 9.0)
    data = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", mopy)
        + wdt_chunk("MOVI", tris)
        + wdt_chunk("MOVT", verts)
        + wdt_chunk("MOTV", motv_first)
        + wdt_chunk("MOTV", motv_second),
    )

    mesh = parse_wmo_group(data)

    assert mesh.uvs.shape == (3, 2)
    assert mesh.uvs.dtype == np.float32
    np.testing.assert_allclose(mesh.uvs, [[0.25, 0.75], [1.5, -0.5], [0.0, 0.0]], atol=1e-6)

    with pytest.raises(FormatError, match="MOTV"):
        parse_wmo_group(
            _pack_mogp(
                WMO_GROUP_FLAG_EXTERIOR,
                wdt_chunk("MOVT", verts) + wdt_chunk("MOTV", bytes(5)),
            )
        )


def test_parse_wmo_group_mpy2_filters_ffff_collision() -> None:
    verts = struct.pack("<9f", 0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 2.0, 0.0)
    tris = struct.pack("<6H", 0, 1, 2, 2, 1, 0)
    # Tri 0: material 12; Tri 1: material 0xFFFF (collision-only)
    mpy2 = struct.pack("<4H", 96, 12, 0, 0xFFFF)
    data = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MPY2", mpy2) + wdt_chunk("MOVI", tris) + wdt_chunk("MOVT", verts),
    )

    mesh = parse_wmo_group(data)

    assert mesh.triangles.tolist() == [[0, 1, 2]]
    assert mesh.material_ids.tolist() == [12]


def test_parse_wmo_group_moba_lod_without_mopy() -> None:
    verts = struct.pack("<9f", 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0)
    # 3 triangles; batches cover tri 0 (large mat 16) and tri 1 (small mat 5), leaving tri 2 unbatched/collision
    tris = struct.pack("<9H", 0, 1, 2, 1, 2, 0, 2, 0, 1)
    batch0 = struct.pack("<6HI3H2B", 0, 0, 0, 0, 0, 16, 0, 3, 0, 2, 0x06, 0)
    batch1 = struct.pack("<6HI3H2B", 0, 0, 0, 0, 0, 99, 3, 3, 0, 2, 0x00, 5)
    data = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOVI", tris) + wdt_chunk("MOVT", verts) + wdt_chunk("MOBA", batch0 + batch1),
    )

    mesh = parse_wmo_group(data)

    assert mesh.triangles.tolist() == [[0, 1, 2], [1, 2, 0]]
    assert mesh.material_ids.tolist() == [16, 5]


def test_parse_wmo_group_errors() -> None:
    with pytest.raises(FormatError, match="no MOGP"):
        parse_wmo_group(wdt_chunk("MVER", struct.pack("<I", 17)))

    with pytest.raises(FormatError, match="references vertex"):
        parse_wmo_group(
            _pack_mogp(
                WMO_GROUP_FLAG_EXTERIOR,
                wdt_chunk("MOVI", struct.pack("<3H", 0, 1, 5)) + wdt_chunk("MOVT", struct.pack("<6f", *[0.0] * 6)),
            )
        )


def test_modf_to_world_coords_axis_scale_and_rotation() -> None:
    entry_id = ModfEntry(
        file_data_id=1,
        name_path=None,
        unique_id=1,
        position=(32.0 * ADT_SIZE_YARDS, 100.0, 48.0 * ADT_SIZE_YARDS),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(0.0, 0.0, 0.0),
        scale=2.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    local = np.array([[10.0, 20.0, 5.0]], dtype=np.float32)

    adt_x, adt_y, z = modf_to_world_coords(entry_id, local)

    # Local (lx=10, ly=20, lz=5) * 2 -> swizzled (20*2=40 east, 5*2=10 up, 10*2=20 south)
    assert adt_x[0] == pytest.approx(32.0 + 40.0 / ADT_SIZE_YARDS, rel=1e-6)
    assert adt_y[0] == pytest.approx(48.0 + 20.0 / ADT_SIZE_YARDS, rel=1e-6)
    assert z[0] == pytest.approx(110.0, abs=1e-4)

    # 90-degree yaw (ry=90): Ry(90) maps MODF +X (east) -> -Z (north) and +Z (south) -> +X (east)
    entry_rot = ModfEntry(
        file_data_id=1,
        name_path=None,
        unique_id=2,
        position=(32.0 * ADT_SIZE_YARDS, 50.0, 48.0 * ADT_SIZE_YARDS),
        rotation_deg=(0.0, 90.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(0.0, 0.0, 0.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    rx, ry, rz = modf_to_world_coords(entry_rot, np.array([[0.0, 10.0, 3.0]], dtype=np.float32))
    assert rx[0] == pytest.approx(32.0, abs=1e-5)
    assert ry[0] == pytest.approx(48.0 - 10.0 / ADT_SIZE_YARDS, rel=1e-6)
    assert rz[0] == pytest.approx(53.0, abs=1e-4)

    # Empty vertices
    ex, ey, ez = modf_to_world_coords(entry_id, np.zeros((0, 3), dtype=np.float32))
    assert (len(ex), len(ey), len(ez)) == (0, 0, 0)

    # Invalid shape
    with pytest.raises(ValueError, match="shape"):
        modf_to_world_coords(entry_id, np.zeros((4,), dtype=np.float32))
    assert math.isfinite(ADT_SIZE_YARDS)


def test_parse_wmo_group_mliq_active_tiles_and_height_fallback() -> None:
    # 3x2 vertices (2x1 tiles): tile (0,0) active (0x00), tile (1,0) masked (0x0F).
    # Vertex (1,0) height is 0.0 and vertex (1,1) height is NaN -> both must fall back to base_z (-6.5).
    mliq = _pack_mliq(
        xverts=3,
        yverts=2,
        base=(10.0, 20.0, -6.5),
        heights=[-6.5, 0.0, -99.0, -5.5, float("nan"), -99.0],
        tile_flags=[0x00, 0x0F],
        material_id=167,
    )
    data = _pack_mogp(WMO_GROUP_FLAG_EXTERIOR, wdt_chunk("MLIQ", mliq), liquid_type=1344)

    mesh = parse_wmo_group(data)

    assert len(mesh.vertices) == 0
    assert len(mesh.triangles) == 0
    assert isinstance(mesh.liquid, WmoLiquidMesh)
    assert mesh.liquid.liquid_type == 1344
    assert mesh.liquid.vertices.shape == (6, 3)
    assert mesh.liquid.vertices.dtype == np.float32
    assert mesh.liquid.triangles.tolist() == [[0, 1, 4], [0, 4, 3]]
    assert mesh.liquid.triangles.dtype == np.uint32
    np.testing.assert_allclose(mesh.liquid.vertices[0], [10.0, 20.0, -6.5], atol=1e-5)
    np.testing.assert_allclose(mesh.liquid.vertices[1], [10.0 + LIQUID_CELL_YARDS, 20.0, -6.5], atol=1e-5)
    np.testing.assert_allclose(mesh.liquid.vertices[3], [10.0, 20.0 + LIQUID_CELL_YARDS, -5.5], atol=1e-5)
    np.testing.assert_allclose(
        mesh.liquid.vertices[4],
        [10.0 + LIQUID_CELL_YARDS, 20.0 + LIQUID_CELL_YARDS, -6.5],
        atol=1e-5,
    )


def test_parse_wmo_group_mliq_all_masked_and_errors() -> None:
    masked_mliq = _pack_mliq(
        xverts=2,
        yverts=2,
        base=(0.0, 0.0, 1.0),
        heights=[1.0, 1.0, 1.0, 1.0],
        tile_flags=[0x0F],
    )
    mesh = parse_wmo_group(_pack_mogp(WMO_GROUP_FLAG_EXTERIOR, wdt_chunk("MLIQ", masked_mliq), liquid_type=5))
    assert mesh.liquid is None

    with pytest.raises(FormatError, match="MLIQ chunk"):
        parse_wmo_group(_pack_mogp(WMO_GROUP_FLAG_EXTERIOR, wdt_chunk("MLIQ", bytes(10)), liquid_type=5))

    with pytest.raises(FormatError, match="MLIQ chunk"):
        parse_wmo_group(_pack_mogp(WMO_GROUP_FLAG_EXTERIOR, wdt_chunk("MLIQ", masked_mliq[:-1]), liquid_type=5))
