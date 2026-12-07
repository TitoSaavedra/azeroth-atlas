"""Unit tests for low-poly 3D building baking (`buildings.py`) and `buildings` CLI subcommand (`cli.py`)."""

from __future__ import annotations

import json
import struct
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
from PIL import Image
from builders import wdt_chunk

from wowmap_import.buildings import (
    BUILDING_TEX_MAX_SIZE,
    DEFAULT_CLUSTER_CELL_YARDS,
    FALLBACK_MATERIAL_RGB,
    MEGA_WMO_EXTENT_YARDS,
    MIN_M2_EXTENT_YARDS,
    TERRAIN_EXAGGERATION_COMPENSATION,
    WMB_BATCH_FLAG_FOLIAGE,
    WMB_BATCH_STRUCT,
    WMB_HEADER_STRUCT,
    WMB_MAGIC,
    WMB_VERTEX_STRIDE,
    WMB_VERSION,
    WMO_LIQUID_COLOR_LAVA,
    WMO_LIQUID_COLOR_SLIME,
    WMO_LIQUID_COLOR_WATER,
    BuildingsStats,
    BuildingsTileEntry,
    _bake_placements_into_buckets,
    _export_building_texture,
    _scan_map_modf,
    _scan_map_objects,
    _select_group_fdid,
    _select_group_indices,
    _write_building_tiles,
    compensate_vertical_height,
    compute_flat_face_normals,
    encode_wmb,
    simplify_mesh_clustering,
    update_buildings_index,
    wmo_liquid_rgb,
)
from wowmap_import.cli import build_parser
from wowmap_import.world import WORLD_SIZE_ADT, placement_of
from wowread.errors import MissingFileError
from wowread.listfile import Listfile
from wowread.m2 import M2_BATCH_SIZE, M2_SKIN_SECTION_SIZE, M2_VERTEX_SIZE, MDDF_FLAG_USE_FILEDATAID, MddfEntry
from wowread.wmo import (
    MODF_FLAG_USE_FILEDATAID,
    MOGP_LIQUID_TYPE_OFFSET,
    WMO_GROUP_FLAG_EXTERIOR,
    ModfEntry,
    WmoGroupInfo,
    WmoRoot,
    modf_to_world_coords,
)


def _pack_mohd(num_textures: int = 1, num_groups: int = 1, num_lod: int = 0) -> bytes:
    """Pack a 64-byte `MOHD` payload."""
    counts = struct.pack("<9I", num_textures, num_groups, 0, 0, 0, 0, 0, 0, 1)
    bounds = struct.pack("<6f2H", -10.0, -10.0, 0.0, 10.0, 10.0, 10.0, 0, num_lod)
    return counts + bounds


def _pack_momt(texture_1: int) -> bytes:
    """Pack one 64-byte `MOMT` material record."""
    fields = [0, 0, 0, texture_1, 0, 0, 0, 0xFFFFFFFF] + [0] * 8
    return struct.pack("<16I", *fields)


def _pack_mogi(flags: int) -> bytes:
    """Pack one 32-byte `MOGI` group metadata record."""
    return struct.pack("<I6fi", flags, -5.0, -5.0, 0.0, 5.0, 5.0, 10.0, -1)


def _pack_mogp(flags: int, subchunks: bytes, *, liquid_type: int = 0) -> bytes:
    """Wrap subchunks inside a `MOGP` chunk with a 68-byte header."""
    header = bytearray(68)
    struct.pack_into("<I", header, 8, flags)
    struct.pack_into("<I", header, MOGP_LIQUID_TYPE_OFFSET, liquid_type)
    return wdt_chunk("MVER", struct.pack("<I", 17)) + wdt_chunk("MOGP", bytes(header) + subchunks)


class _FakeStorage:
    """Minimal in-memory CASC storage stub for synthetic buildings baking tests."""

    def __init__(self, files: dict[int, bytes]) -> None:
        self._files = files

    def read_fdid(self, file_data_id: int) -> bytes:
        if file_data_id not in self._files:
            raise MissingFileError(f"missing fdid {file_data_id}")
        return self._files[file_data_id]

    def locate_local_fdids(self, file_data_ids: list[int]) -> dict[int, bytes]:
        return {fdid: fdid.to_bytes(4, "big") for fdid in file_data_ids if fdid in self._files}

    def read_ekey(self, ekey: bytes) -> bytes:
        fdid = int.from_bytes(ekey, "big")
        return self.read_fdid(fdid)


def _pack_blp2_raw_bgra(width: int, height: int, rgba: tuple[int, int, int, int]) -> bytes:
    """Build a synthetic solid-color BLP2 encoding-3 (raw BGRA) texture for tests."""
    header = bytearray(148)
    bgra = bytes([rgba[2], rgba[1], rgba[0], rgba[3]])
    payload = bgra * (width * height)
    struct.pack_into("<4sIBBBBII", header, 0, b"BLP2", 1, 3, 8, 0, 0, width, height)
    struct.pack_into("<I", header, 20, 148)
    struct.pack_into("<I", header, 84, len(payload))
    return bytes(header) + payload


def test_simplify_mesh_clustering_merges_vertices_preserves_uvs_and_drops_degenerates() -> None:
    # Vertices 0 & 1 fall inside voxel (0, 0, 0); vertex 2 in (2, 0, 0); vertex 3 in (0, 2, 0); vertex 4 in (2, 2, 0).
    vertices = np.array(
        [
            [0.0, 0.0, 0.0],
            [0.4, 0.2, 0.0],
            [5.0, 0.0, 0.0],
            [0.0, 5.0, 0.0],
            [5.0, 5.0, 0.0],
        ],
        dtype=np.float32,
    )
    uvs = np.array(
        [
            [0.0, 0.0],
            [1.0, 1.0],
            [1.0, 0.0],
            [0.0, 1.0],
            [0.5, 0.5],
        ],
        dtype=np.float32,
    )
    # Tri 0 collapses (0, 1, 2) -> two vertices share cell (0,0,0), degenerate!
    # Tri 1 (0, 2, 3) and Tri 2 (1, 3, 4) share clustered cell (0,0,0) via different original vertices (0 vs 1)
    # and must keep their original per-corner MOTV UVs ([0,0] vs [1,1]).
    triangles = np.array([[0, 1, 2], [0, 2, 3], [1, 3, 4]], dtype=np.uint32)
    material_ids = np.array([4, 9, 2], dtype=np.uint8)

    tri_pos, tri_uvs, tri_mats = simplify_mesh_clustering(
        vertices,
        uvs,
        triangles,
        material_ids,
        cell_yards=DEFAULT_CLUSTER_CELL_YARDS,
    )

    assert tri_pos.dtype == np.float32
    assert tri_uvs.dtype == np.float32
    assert tri_mats.dtype == np.uint8
    assert tri_pos.shape == (2, 3, 3)
    assert tri_uvs.shape == (2, 3, 2)
    assert tri_mats.tolist() == [9, 2]
    # Merged cell mean of [0,0,0] and [0.4,0.2,0] is [0.2, 0.1, 0.0] for both surviving triangles' corner 0
    np.testing.assert_allclose(tri_pos[0, 0], [0.2, 0.1, 0.0], atol=1e-5)
    np.testing.assert_allclose(tri_pos[1, 0], [0.2, 0.1, 0.0], atol=1e-5)
    # Original MOTV UVs are preserved per triangle corner without averaging across the merged cell
    np.testing.assert_allclose(tri_uvs[0], [[0.0, 0.0], [1.0, 0.0], [0.0, 1.0]], atol=1e-6)
    np.testing.assert_allclose(tri_uvs[1], [[1.0, 1.0], [0.0, 1.0], [0.5, 0.5]], atol=1e-6)

    with pytest.raises(ValueError, match="positive"):
        simplify_mesh_clustering(vertices, uvs, triangles, material_ids, cell_yards=0.0)


def test_compute_flat_face_normals_roof_points_up_and_nw_walls_face_sun() -> None:
    entry = ModfEntry(
        file_data_id=1,
        name_path=None,
        unique_id=1,
        position=(0.0, 0.0, 0.0),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    # Local WMO (+Z up): CCW upward roof (0,0,10) -> (1,0,10) -> (0,1,10),
    # plus West-facing wall (-ly -> -x_east) and North-facing wall (-lx -> -y_south).
    local_verts = np.array(
        [
            [0.0, 0.0, 10.0],
            [1.0, 0.0, 10.0],
            [0.0, 1.0, 10.0],
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0],
            [0.0, 1.0, 0.0],
        ],
        dtype=np.float32,
    )
    tris = np.array(
        [
            [0, 1, 2],  # Roof (+Z up)
            [3, 4, 5],  # West wall (-X east)
            [3, 5, 6],  # North wall (-Y south)
        ],
        dtype=np.uint32,
    )

    adt_x, adt_y, z_yards = modf_to_world_coords(entry, local_verts)
    pos_yards = np.column_stack((adt_x * (1600.0 / 3.0), adt_y * (1600.0 / 3.0), z_yards)).astype(np.float32)
    normals = compute_flat_face_normals(pos_yards, tris)

    np.testing.assert_allclose(normals[0], [0.0, 0.0, 1.0], atol=1e-5)
    np.testing.assert_allclose(normals[1], [-1.0, 0.0, 0.0], atol=1e-5)
    np.testing.assert_allclose(normals[2], [0.0, -1.0, 0.0], atol=1e-5)


def test_encode_wmb_binary_layout_matches_web_reader() -> None:
    empty = encode_wmb(
        np.zeros((0, 3), dtype=np.float32),
        np.zeros((0, 2), dtype=np.float32),
        np.zeros((0, 3), dtype=np.float32),
        np.zeros((0, 3), dtype=np.uint8),
        np.zeros(0, dtype=np.uint32),
    )
    assert len(empty) == 16
    assert WMB_HEADER_STRUCT.unpack(empty) == (WMB_MAGIC, WMB_VERSION, 0, 0)

    # Two triangles with unsorted texture FDIDs (200 first, 0 second) -> sorted batches: [0 (3 verts), 200 (3 verts)]
    positions = np.array(
        [
            [0.5, 0.25, 120.5],
            [0.51, 0.25, 120.5],
            [0.5, 0.26, 125.0],
            [0.6, 0.35, 10.0],
            [0.61, 0.35, 10.0],
            [0.6, 0.36, 12.0],
        ],
        dtype=np.float32,
    )
    uvs = np.array(
        [
            [0.25, 0.75],
            [0.5, 0.75],
            [0.25, 1.0],
            [0.0, 0.0],
            [1.0, 0.0],
            [0.0, 1.0],
        ],
        dtype=np.float32,
    )
    normals = np.array(
        [
            [0.0, 0.0, 2.0],
            [-1.0, -1.0, 0.0],
            [0.0, 0.0, 0.0],
            [0.0, 0.0, 1.0],
            [0.0, 0.0, 1.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float32,
    )
    colors = np.array(
        [
            [200, 180, 160],
            [100, 110, 120],
            [152, 148, 140],
            [50, 60, 70],
            [50, 60, 70],
            [50, 60, 70],
        ],
        dtype=np.uint8,
    )
    tri_fdids = np.array([200, 0], dtype=np.uint32)

    blob = encode_wmb(positions, uvs, normals, colors, tri_fdids)
    batch_count = 2
    assert len(blob) == 16 + batch_count * WMB_BATCH_STRUCT.size + 6 * WMB_VERTEX_STRIDE

    magic, version, vcount, batches = WMB_HEADER_STRUCT.unpack_from(blob, 0)
    assert magic == b"WMB2"
    assert version == 2
    assert vcount == 6
    assert batches == 2

    b0 = WMB_BATCH_STRUCT.unpack_from(blob, 16)
    b1 = WMB_BATCH_STRUCT.unpack_from(blob, 16 + WMB_BATCH_STRUCT.size)
    assert b0 == (0, 0, 3)
    assert b1 == (200, 3, 3)

    vertex_fmt = struct.Struct("<3f2f4b4B")
    assert vertex_fmt.size == WMB_VERTEX_STRIDE
    payload_offset = 16 + batch_count * WMB_BATCH_STRUCT.size

    # Batch 0 (fdid=0) holds original triangle 1
    v_b0 = vertex_fmt.unpack_from(blob, payload_offset)
    assert v_b0[0:3] == pytest.approx((0.6, 0.35, 10.0), rel=1e-6)
    assert v_b0[3:5] == pytest.approx((0.0, 0.0), abs=1e-6)
    assert v_b0[5:9] == (0, 0, 127, 0)
    assert v_b0[9:12] == (50, 60, 70)

    # Batch 1 (fdid=200) holds original triangle 0
    v_b1_0 = vertex_fmt.unpack_from(blob, payload_offset + 3 * WMB_VERTEX_STRIDE)
    assert v_b1_0[0:3] == pytest.approx((0.5, 0.25, 120.5), rel=1e-6)
    assert v_b1_0[3:5] == pytest.approx((0.25, 0.75), abs=1e-6)
    assert v_b1_0[5:9] == (0, 0, 127, 0)
    assert v_b1_0[9:12] == (200, 180, 160)

    v_b1_1 = vertex_fmt.unpack_from(blob, payload_offset + 4 * WMB_VERTEX_STRIDE)
    expected_diag = round(-127.0 / np.sqrt(2.0))
    assert v_b1_1[5:8] == (expected_diag, expected_diag, 0)

    # Zero-length normal falls back to +Z (0, 0, 127)
    v_b1_2 = vertex_fmt.unpack_from(blob, payload_offset + 5 * WMB_VERTEX_STRIDE)
    assert v_b1_2[5:8] == (0, 0, 127)


def test_update_buildings_index_preserves_other_maps_and_sorts(tmp_path: Path) -> None:
    index_path = tmp_path / "3d" / "index.json"

    # Initial bake for Kalimdor (map 1: world_x=4..52, world_y=32..87)
    kalimdor_tiles = [
        BuildingsTileEntry(wx=30, wy=50, file="30_50.wmb", triangles=12, bytes=736),
        BuildingsTileEntry(wx=28, wy=45, file="28_45.wmb", triangles=8, bytes=496),
    ]
    update_buildings_index(index_path, kalimdor_tiles, replace_rect=placement_of(1).world_rect())
    assert not index_path.with_name("index.json.part").exists()

    # Subsequent bake for Eastern Kingdoms (map 0: world_x=79..101, world_y=38..79)
    ek_tiles = [
        BuildingsTileEntry(wx=80, wy=64, file="80_64.wmb", triangles=100, bytes=6016),
    ]
    merged = update_buildings_index(index_path, ek_tiles, replace_rect=placement_of(0).world_rect())

    assert [(t["wx"], t["wy"]) for t in merged] == [(28, 45), (30, 50), (80, 64)]
    loaded = json.loads(index_path.read_text(encoding="utf-8"))
    assert loaded == {"version": WMB_VERSION, "tiles": merged}

    # Re-baking map 0 with updated tile replaces map 0 only and keeps Kalimdor intact
    ek_tiles_v2 = [
        BuildingsTileEntry(wx=81, wy=64, file="81_64.wmb", triangles=50, bytes=3016),
    ]
    merged_v2 = update_buildings_index(index_path, ek_tiles_v2, replace_rect=placement_of(0).world_rect())
    assert [(t["wx"], t["wy"]) for t in merged_v2] == [(28, 45), (30, 50), (81, 64)]


def test_detail_level_constants_match_next_tier() -> None:
    assert DEFAULT_CLUSTER_CELL_YARDS == 1.0
    assert BUILDING_TEX_MAX_SIZE == 512


def test_select_group_indices_includes_all_groups() -> None:
    root_mixed = WmoRoot(
        num_textures=0,
        num_groups=3,
        num_portals=0,
        wmo_id=1,
        flags=0,
        num_lod=0,
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        materials=(),
        groups=(
            WmoGroupInfo(flags=WMO_GROUP_FLAG_EXTERIOR, bounds_min=(0, 0, 0), bounds_max=(1, 1, 1), name_offset=-1),
            WmoGroupInfo(flags=0x2000, bounds_min=(0, 0, 0), bounds_max=(1, 1, 1), name_offset=-1),
            WmoGroupInfo(flags=0x0040, bounds_min=(0, 0, 0), bounds_max=(1, 1, 1), name_offset=-1),
        ),
        group_fdids=(),
    )
    assert _select_group_indices(root_mixed) == [0, 1, 2]

    root_interior_only = WmoRoot(
        num_textures=0,
        num_groups=2,
        num_portals=0,
        wmo_id=2,
        flags=0,
        num_lod=0,
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        materials=(),
        groups=(
            WmoGroupInfo(flags=0x2000, bounds_min=(0, 0, 0), bounds_max=(1, 1, 1), name_offset=-1),
            WmoGroupInfo(flags=0x2000, bounds_min=(0, 0, 0), bounds_max=(1, 1, 1), name_offset=-1),
        ),
        group_fdids=(),
    )
    assert _select_group_indices(root_interior_only) == [0, 1]


def test_select_group_fdid_prefers_lod1_then_lod2_then_lod0() -> None:
    listfile = Listfile({})
    base_kwargs = {
        "num_textures": 0,
        "num_groups": 2,
        "num_portals": 0,
        "wmo_id": 10,
        "flags": 0,
        "num_lod": 4,
        "bounds_min": (0.0, 0.0, 0.0),
        "bounds_max": (1.0, 1.0, 1.0),
        "materials": (),
        "groups": (),
    }
    root_all_lods = WmoRoot(
        **base_kwargs,
        # 2 groups x 4 LODs: [g0_l0, g1_l0, g0_l1, g1_l1, g0_l2, g1_l2, g0_l3, g1_l3]
        group_fdids=(100, 101, 200, 201, 300, 301, 400, 401),
    )
    assert _select_group_fdid(root_all_lods, 0, None, listfile) == (200, False)
    assert _select_group_fdid(root_all_lods, 1, None, listfile) == (201, False)

    root_missing_lod1 = WmoRoot(
        **base_kwargs,
        group_fdids=(100, 101, 0, 0, 300, 0, 400, 401),
    )
    assert _select_group_fdid(root_missing_lod1, 0, None, listfile) == (300, False)
    assert _select_group_fdid(root_missing_lod1, 1, None, listfile) == (101, True)


def test_bake_and_write_buildings_deduplicated_with_fallback_color(tmp_path: Path) -> None:
    wmo_root_fdid = 5000
    wmo_group_fdid = 5001
    missing_tex_fdid = 9999

    root_bytes = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=1, num_groups=1, num_lod=0))
        + wdt_chunk("MOMT", _pack_momt(texture_1=missing_tex_fdid))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR))
        + wdt_chunk("GFID", struct.pack("<I", wmo_group_fdid))
    )
    verts = struct.pack("<9f", 0.0, 0.0, 50.0, 5.0, 0.0, 50.0, 0.0, 5.0, 50.0)
    tris = struct.pack("<3H", 0, 1, 2)
    mopy = struct.pack("<2B", 0x20, 0)
    group_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", mopy) + wdt_chunk("MOVI", tris) + wdt_chunk("MOVT", verts),
    )

    storage = _FakeStorage({wmo_root_fdid: root_bytes, wmo_group_fdid: group_bytes})
    listfile = Listfile({})
    placement = placement_of(2991)  # Isla Zephras has min_terrain_z = 200.0
    entry = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=777,
        position=(28.5 * (1600.0 / 3.0), 220.0, 25.5 * (1600.0 / 3.0)),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    stats = BuildingsStats(unique_wmos=1)

    buckets = _bake_placements_into_buckets(storage, listfile, {777: entry}, placement, stats, tiles_dir=tmp_path)  # type: ignore[arg-type]
    written = _write_building_tiles(tmp_path, buckets, placement, stats)

    assert stats.wmo_groups == 1
    assert stats.triangles_in == 1
    assert stats.triangles_out == 1
    assert stats.texture_errors == 1
    assert stats.textures_written == 0
    assert stats.wmb_tiles_written == 1
    assert len(written) == 1

    expected_wx = 28 + placement.world_x
    expected_wy = 25 + placement.world_y
    tile = written[0]
    assert (tile.wx, tile.wy) == (expected_wx, expected_wy)
    assert tile.file == f"{expected_wx}_{expected_wy}.wmb"
    assert tile.bytes == 16 + WMB_BATCH_STRUCT.size + 3 * WMB_VERTEX_STRIDE

    wmb_bytes = (tmp_path / "3d" / tile.file).read_bytes()
    assert len(wmb_bytes) == tile.bytes
    assert WMB_HEADER_STRUCT.unpack_from(wmb_bytes, 0) == (b"WMB2", 2, 3, 1)
    assert WMB_BATCH_STRUCT.unpack_from(wmb_bytes, 16) == (0, 0, 3)
    x0, y0, z0, u0, v0, nx0, ny0, nz0, _, r0, g0, b0, _ = struct.unpack_from(
        "<3f2f4b4B",
        wmb_bytes,
        16 + WMB_BATCH_STRUCT.size,
    )
    assert x0 == pytest.approx((28.5 + placement.world_x) / WORLD_SIZE_ADT, rel=1e-5)
    assert y0 == pytest.approx((25.5 + placement.world_y) / WORLD_SIZE_ADT, rel=1e-5)
    # 220.0 + 50.0 - min_terrain_z (200.0) = 70.0 yards raw; non-mega WMO anchor_z = 20.0 -> 20.0 + 50.0 / 0.55
    expected_z = 20.0 + (70.0 - 20.0) / TERRAIN_EXAGGERATION_COMPENSATION
    assert z0 == pytest.approx(expected_z, abs=1e-3)
    assert (u0, v0) == pytest.approx((0.0, 0.0), abs=1e-6)
    assert (nx0, ny0, nz0) == (0, 0, 127)
    assert (r0, g0, b0) == FALLBACK_MATERIAL_RGB


def test_bake_exports_webp_textures_and_batched_motv_uvs(tmp_path: Path) -> None:
    wmo_root_fdid = 6000
    wmo_group_fdid = 6001
    tex_opaque_fdid = 7100
    tex_alpha_fdid = 7200

    root_bytes = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=2, num_groups=1, num_lod=0))
        + wdt_chunk("MOMT", _pack_momt(texture_1=tex_opaque_fdid) + _pack_momt(texture_1=tex_alpha_fdid))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR))
        + wdt_chunk("GFID", struct.pack("<I", wmo_group_fdid))
    )
    verts = struct.pack(
        "<12f",
        0.0, 0.0, 50.0,
        5.0, 0.0, 50.0,
        0.0, 5.0, 50.0,
        5.0, 5.0, 50.0,
    )
    uvs = struct.pack("<8f", 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0)
    tris = struct.pack("<6H", 0, 1, 2, 1, 3, 2)
    mopy = struct.pack("<4B", 0x20, 1, 0x20, 0)
    group_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", mopy) + wdt_chunk("MOVI", tris) + wdt_chunk("MOVT", verts) + wdt_chunk("MOTV", uvs),
    )

    # 1024x512 opaque texture -> must resize to 512x256 RGB WebP
    opaque_blp = _pack_blp2_raw_bgra(1024, 512, (180, 90, 45, 255))
    # 16x16 alpha texture -> exported as 16x16 RGB WebP (drops WoW specular alpha)
    alpha_blp = _pack_blp2_raw_bgra(16, 16, (40, 120, 200, 128))

    storage = _FakeStorage(
        {
            wmo_root_fdid: root_bytes,
            wmo_group_fdid: group_bytes,
            tex_opaque_fdid: opaque_blp,
            tex_alpha_fdid: alpha_blp,
        }
    )
    listfile = Listfile({})
    placement = placement_of(2991)
    entry = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=888,
        position=(28.5 * (1600.0 / 3.0), 220.0, 25.5 * (1600.0 / 3.0)),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    stats = BuildingsStats(unique_wmos=1)

    buckets = _bake_placements_into_buckets(storage, listfile, {888: entry}, placement, stats, tiles_dir=tmp_path)  # type: ignore[arg-type]
    written = _write_building_tiles(tmp_path, buckets, placement, stats)

    assert stats.textures_written == 2
    assert stats.texture_errors == 0
    assert len(written) == 1

    opaque_webp = tmp_path / "3d" / "tex" / f"{tex_opaque_fdid}.webp"
    alpha_webp = tmp_path / "3d" / "tex" / f"{tex_alpha_fdid}.webp"
    assert opaque_webp.is_file()
    assert alpha_webp.is_file()
    assert not opaque_webp.with_name(opaque_webp.name + ".part").exists()

    with Image.open(opaque_webp) as img:
        assert img.format == "WEBP"
        assert img.size == (BUILDING_TEX_MAX_SIZE, 256)
        assert img.mode == "RGB"
    with Image.open(alpha_webp) as img:
        assert img.format == "WEBP"
        assert img.size == (16, 16)
        assert img.mode == "RGB"

    wmb_bytes = (tmp_path / "3d" / written[0].file).read_bytes()
    assert WMB_HEADER_STRUCT.unpack_from(wmb_bytes, 0) == (b"WMB2", 2, 6, 2)
    assert WMB_BATCH_STRUCT.unpack_from(wmb_bytes, 16) == (tex_opaque_fdid, 0, 3)
    assert WMB_BATCH_STRUCT.unpack_from(wmb_bytes, 16 + WMB_BATCH_STRUCT.size) == (tex_alpha_fdid, 3, 3)

    # Batch 0 (tex_opaque_fdid) vertex 0 has MOTV UV (1.0, 0.0) from tri 1 (verts 1, 3, 2)
    payload_offset = 16 + 2 * WMB_BATCH_STRUCT.size
    _, _, _, u0, v0, *_ = struct.unpack_from("<3f2f4b4B", wmb_bytes, payload_offset)
    assert (u0, v0) == pytest.approx((1.0, 0.0), abs=1e-6)

    # Second run with textures already at target resolution does not rewrite them
    stats_rerun = BuildingsStats(unique_wmos=1)
    _bake_placements_into_buckets(storage, listfile, {888: entry}, placement, stats_rerun, tiles_dir=tmp_path)  # type: ignore[arg-type]
    assert stats_rerun.textures_written == 0

    # Downgrading opaque_webp to 256x128 triggers re-export back to 512x256 while skipping 16x16 RGB
    Image.new("RGB", (256, 128), (180, 90, 45)).save(opaque_webp, format="WEBP")
    stats_upgrade = BuildingsStats(unique_wmos=1)
    _bake_placements_into_buckets(storage, listfile, {888: entry}, placement, stats_upgrade, tiles_dir=tmp_path)  # type: ignore[arg-type]
    assert stats_upgrade.textures_written == 1
    with Image.open(opaque_webp) as upgraded:
        assert upgraded.size == (BUILDING_TEX_MAX_SIZE, 256)


def test_export_webp_drops_zero_alpha_and_upgrades_existing_rgba(tmp_path: Path) -> None:
    wmo_root_fdid = 6100
    wmo_group_fdid = 6101
    tex_specular_zero_fdid = 7300

    root_bytes = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=1, num_groups=1, num_lod=0))
        + wdt_chunk("MOMT", _pack_momt(texture_1=tex_specular_zero_fdid))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR))
        + wdt_chunk("GFID", struct.pack("<I", wmo_group_fdid))
    )
    verts = struct.pack("<9f", 0.0, 0.0, 50.0, 5.0, 0.0, 50.0, 0.0, 5.0, 50.0)
    tris = struct.pack("<3H", 0, 1, 2)
    mopy = struct.pack("<2B", 0x20, 0)
    group_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", mopy) + wdt_chunk("MOVI", tris) + wdt_chunk("MOVT", verts),
    )

    # Matte WoW BLP texture with alpha == 0 (specular mask) and non-black RGB (180, 140, 100)
    specular_zero_blp = _pack_blp2_raw_bgra(16, 16, (180, 140, 100, 0))
    storage = _FakeStorage(
        {
            wmo_root_fdid: root_bytes,
            wmo_group_fdid: group_bytes,
            tex_specular_zero_fdid: specular_zero_blp,
        }
    )
    listfile = Listfile({})
    placement = placement_of(2991)
    entry = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=889,
        position=(28.5 * (1600.0 / 3.0), 220.0, 25.5 * (1600.0 / 3.0)),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )

    stats = BuildingsStats(unique_wmos=1)
    _bake_placements_into_buckets(storage, listfile, {889: entry}, placement, stats, tiles_dir=tmp_path)  # type: ignore[arg-type]
    assert stats.textures_written == 1

    webp_path = tmp_path / "3d" / "tex" / f"{tex_specular_zero_fdid}.webp"
    with Image.open(webp_path) as img:
        assert img.mode == "RGB"
        assert img.size == (16, 16)
        r, g, b = img.getpixel((8, 8))
        assert abs(r - 180) <= 3
        assert abs(g - 140) <= 3
        assert abs(b - 100) <= 3

    # Pre-existing full-size RGBA WebP on disk (from old exporter with alpha==0 zeroed to black) must be overwritten
    Image.new("RGBA", (16, 16), (0, 0, 0, 0)).save(webp_path, format="WEBP", quality=80)
    with Image.open(webp_path) as legacy:
        assert legacy.mode == "RGBA"

    stats_upgrade = BuildingsStats(unique_wmos=1)
    _bake_placements_into_buckets(storage, listfile, {889: entry}, placement, stats_upgrade, tiles_dir=tmp_path)  # type: ignore[arg-type]
    assert stats_upgrade.textures_written == 1
    with Image.open(webp_path) as upgraded:
        assert upgraded.mode == "RGB"
        r, g, b = upgraded.getpixel((8, 8))
        assert abs(r - 180) <= 3
        assert abs(g - 140) <= 3
        assert abs(b - 100) <= 3


def test_cli_buildings_subcommand_parsing() -> None:
    parser = build_parser()

    args_single = parser.parse_args(["buildings", "--map-id", "0"])
    assert args_single.command == "buildings"
    assert args_single.map_id == 0
    assert args_single.all is False
    assert args_single.no_db is False

    args_all = parser.parse_args(["buildings", "--all", "--no-db"])
    assert args_all.command == "buildings"
    assert args_all.all is True
    assert args_all.map_id is None
    assert args_all.no_db is True

    with pytest.raises(SystemExit):
        parser.parse_args(["buildings"])
    with pytest.raises(SystemExit):
        parser.parse_args(["buildings", "--all", "--map-id", "0"])


def test_scan_map_modf_deduplicates_unique_id_across_adts() -> None:
    from builders import maid_payload
    from wowmap_import.world import Placement, Footprint

    # Two ADTs (1, 1) and (2, 1) both reference unique_id=42 (multi-ADT WMO) plus unique_id=43 on ADT (2, 1).
    modf_a = struct.pack(
        "<II12f4H", 5000, 42, 100.0, 10.0, 200.0, 0.0, 0.0, 0.0, 0, 0, 0, 1, 1, 1, MODF_FLAG_USE_FILEDATAID, 0, 0, 1024
    )
    modf_b = modf_a + struct.pack(
        "<II12f4H", 5001, 43, 120.0, 15.0, 210.0, 0.0, 0.0, 0.0, 0, 0, 0, 1, 1, 1, MODF_FLAG_USE_FILEDATAID, 0, 0, 1024
    )
    obj0_a = wdt_chunk("MODF", modf_a)
    obj0_b = wdt_chunk("MODF", modf_b)
    wdt_bytes = wdt_chunk(
        "MAID",
        maid_payload(
            {
                1 * 64 + 1: [0, 8001, 0, 0, 0, 0, 0, 0],
                1 * 64 + 2: [0, 8002, 0, 0, 0, 0, 0, 0],
            }
        ),
    )

    storage = _FakeStorage({9000: wdt_bytes, 8001: obj0_a, 8002: obj0_b})
    listfile = Listfile({"world/maps/azeroth/azeroth.wdt": 9000})
    placement = Placement(
        map_id=0,
        world_x=0,
        world_y=0,
        footprint=Footprint(min_x=0, max_x=5, min_y=0, max_y=5),
    )
    stats = BuildingsStats()

    deduped = _scan_map_modf(storage, listfile, 0, "azeroth", placement, stats)  # type: ignore[arg-type]

    assert stats.obj0_read == 2
    assert stats.modf_entries == 3
    assert stats.unique_wmos == 2
    assert sorted(deduped) == [42, 43]


def test_cli_main_dispatches_buildings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from wowmap_import.cli import main

    wow_root = tmp_path / "wow"
    wow_root.mkdir()
    monkeypatch.setenv("WOW_ROOT", str(wow_root))
    monkeypatch.setenv("TILES_DIR", str(tmp_path / "tiles"))
    monkeypatch.setenv("CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.delenv("DATABASE_URL", raising=False)

    with patch("wowmap_import.cli.run_buildings_maps") as mock_run:
        exit_code = main(["buildings", "--map-id", "0", "--no-db"])

    assert exit_code == 0
    mock_run.assert_called_once()
    called_settings, called_maps = mock_run.call_args.args
    assert called_settings.tiles_dir == tmp_path / "tiles"
    assert called_maps == [0]
    assert mock_run.call_args.kwargs == {"write_db": False}


def test_wmo_liquid_rgb_categories() -> None:
    assert wmo_liquid_rgb(3) == WMO_LIQUID_COLOR_LAVA
    assert wmo_liquid_rgb(7) == WMO_LIQUID_COLOR_LAVA
    assert wmo_liquid_rgb(1295) == WMO_LIQUID_COLOR_LAVA
    assert wmo_liquid_rgb(4) == WMO_LIQUID_COLOR_SLIME
    assert wmo_liquid_rgb(20) == WMO_LIQUID_COLOR_SLIME
    assert wmo_liquid_rgb(5) == WMO_LIQUID_COLOR_WATER
    assert wmo_liquid_rgb(1344) == WMO_LIQUID_COLOR_WATER


def test_bake_city_mliq_with_lod0_fallback_and_colors(tmp_path: Path) -> None:
    wmo_root_fdid = 8000
    g0_lod0 = 8001
    g0_lod1 = 8002
    g1_lod0 = 8003
    g2_lod0 = 8004

    # 3 groups: group 0 has LOD1 (without MLIQ) + LOD0 (with Stormwind canal MLIQ liquid_type=1344);
    # group 1 has Ironforge lava (liquid_type=7); group 2 has Undercity slime (liquid_type=4).
    root_bytes = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=0, num_groups=3, num_lod=2))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR) * 3)
        + wdt_chunk("GFID", struct.pack("<6I", g0_lod0, g1_lod0, g2_lod0, g0_lod1, 0, 0))
    )

    verts_solid = struct.pack("<9f", 0.0, 0.0, 20.0, 5.0, 0.0, 20.0, 0.0, 5.0, 20.0)
    tris_solid = struct.pack("<3H", 0, 1, 2)
    mopy_solid = struct.pack("<2B", 0x20, 0)

    def _mliq_chunk(base_z: float) -> bytes:
        hdr = struct.pack("<IIII3fH", 2, 2, 1, 1, 0.0, 0.0, base_z, 0)
        verts = b"".join(struct.pack("<If", 0, base_z) for _ in range(4))
        return wdt_chunk("MLIQ", hdr + verts + b"\x00")

    g0_lod1_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOVI", tris_solid) + wdt_chunk("MOVT", verts_solid) + wdt_chunk("MOBA", struct.pack("<6HI3H2B", 0, 0, 0, 0, 0, 0, 0, 3, 0, 2, 0, 0)),
    )
    g0_lod0_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", mopy_solid) + wdt_chunk("MOVI", tris_solid) + wdt_chunk("MOVT", verts_solid) + _mliq_chunk(-6.5),
        liquid_type=1344,
    )
    g1_lod0_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        _mliq_chunk(-12.0),
        liquid_type=7,
    )
    g2_lod0_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        _mliq_chunk(-20.0),
        liquid_type=4,
    )

    storage = _FakeStorage(
        {
            wmo_root_fdid: root_bytes,
            g0_lod0: g0_lod0_bytes,
            g0_lod1: g0_lod1_bytes,
            g1_lod0: g1_lod0_bytes,
            g2_lod0: g2_lod0_bytes,
        }
    )
    listfile = Listfile({})
    placement = placement_of(0)
    entry = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=999,
        position=(31.5 * (1600.0 / 3.0), 100.0, 48.5 * (1600.0 / 3.0)),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(1.0, 1.0, 1.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    stats = BuildingsStats(unique_wmos=1)

    buckets = _bake_placements_into_buckets(storage, listfile, {999: entry}, placement, stats, tiles_dir=tmp_path)  # type: ignore[arg-type]
    written = _write_building_tiles(tmp_path, buckets, placement, stats)

    # 1 solid tri (from g0_lod1) + 2 liquid tris * 3 groups = 7 triangles, all untextured (fdid=0)
    assert stats.wmo_groups == 3
    assert stats.triangles_in == 7
    assert stats.triangles_out == 7
    assert len(written) == 1

    wmb_bytes = (tmp_path / "3d" / written[0].file).read_bytes()
    assert WMB_HEADER_STRUCT.unpack_from(wmb_bytes, 0) == (b"WMB2", 2, 21, 1)
    assert WMB_BATCH_STRUCT.unpack_from(wmb_bytes, 16) == (0, 0, 21)

    payload_offset = 16 + WMB_BATCH_STRUCT.size
    observed_colors: set[tuple[int, int, int]] = set()
    observed_normals: list[tuple[int, int, int]] = []
    for vi in range(21):
        _, _, _, _, _, nx, ny, nz, _, r, g, b, _ = struct.unpack_from(
            "<3f2f4b4B",
            wmb_bytes,
            payload_offset + vi * WMB_VERTEX_STRIDE,
        )
        observed_colors.add((r, g, b))
        observed_normals.append((nx, ny, nz))

    assert WMO_LIQUID_COLOR_WATER in observed_colors
    assert WMO_LIQUID_COLOR_LAVA in observed_colors
    assert WMO_LIQUID_COLOR_SLIME in observed_colors
    assert all(n == (0, 0, 127) for n in observed_normals)


def _m2_chunk(chunk_id: str, payload: bytes) -> bytes:
    """Pack a forward-ID M2 chunk (`<4sI` + payload)."""
    return chunk_id.encode("ascii") + len(payload).to_bytes(4, "little") + payload


def _build_synthetic_m2(
    vertices: list[tuple[tuple[float, float, float], tuple[float, float]]],
    *,
    skin_fdids: tuple[int, ...],
    texture_fdids: tuple[int, ...],
    tex_lookup: tuple[int, ...] = (0,),
    materials: tuple[tuple[int, int], ...] = (),
    has_ldv1: bool = False,
    bbox: tuple[float, float, float, float, float, float] = (-1.0, -1.0, -1.0, 1.0, 1.0, 1.0),
) -> bytes:
    """Assemble a minimal chunked `MD21`/`SFID`/`TXID`/(optional `LDV1`) M2 payload."""
    header_size = 0xC0
    ofs_vertices = header_size
    vert_buf = bytearray()
    for pos, uv in vertices:
        rec = bytearray(M2_VERTEX_SIZE)
        struct.pack_into("<3f", rec, 0, *pos)
        struct.pack_into("<2f", rec, 32, *uv)
        vert_buf += rec
    ofs_lookup = ofs_vertices + len(vert_buf)
    lookup_buf = struct.pack(f"<{len(tex_lookup)}H", *tex_lookup) if tex_lookup else b""
    ofs_materials = ofs_lookup + len(lookup_buf)
    mat_buf = b"".join(struct.pack("<2H", flags, blend) for flags, blend in materials)

    md20_hdr = bytearray(header_size)
    md20_hdr[0:4] = b"MD20"
    struct.pack_into("<I", md20_hdr, 0x04, 274)
    struct.pack_into("<2I", md20_hdr, 0x3C, len(vertices), ofs_vertices if vertices else 0)
    struct.pack_into("<2I", md20_hdr, 0x70, len(materials), ofs_materials if materials else 0)
    struct.pack_into("<2I", md20_hdr, 0x80, len(tex_lookup), ofs_lookup if tex_lookup else 0)
    struct.pack_into("<6f", md20_hdr, 0xA0, *bbox)

    out = _m2_chunk("MD21", bytes(md20_hdr) + bytes(vert_buf) + lookup_buf + mat_buf)
    if has_ldv1:
        out += _m2_chunk("LDV1", b"\x00" * 16)
    if skin_fdids:
        out += _m2_chunk("SFID", struct.pack(f"<{len(skin_fdids)}I", *skin_fdids))
    if texture_fdids:
        out += _m2_chunk("TXID", struct.pack(f"<{len(texture_fdids)}I", *texture_fdids))
    return out


def _build_synthetic_skin(
    skin_vertices: tuple[int, ...],
    skin_indices: tuple[int, ...],
    *,
    tex_combo: int = 0,
    bone_count_max: int = 0,
) -> bytes:
    """Assemble a single-submesh, single-batch `.skin` binary payload."""
    header_size = 48
    ofs_verts = header_size
    verts_buf = struct.pack(f"<{len(skin_vertices)}H", *skin_vertices) if skin_vertices else b""
    ofs_indices = ofs_verts + len(verts_buf)
    idx_buf = struct.pack(f"<{len(skin_indices)}H", *skin_indices) if skin_indices else b""
    ofs_sub = ofs_indices + len(idx_buf)
    sub_buf = struct.pack("<10H7f", 0, 0, 0, 0, 0, len(skin_indices), 0, 0, 0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0)
    ofs_bat = ofs_sub + M2_SKIN_SECTION_SIZE
    bat_buf = struct.pack("<Bb11H", 16, 0, 0, 0, 0, 0, 0, 0, 1, tex_combo, 0, 0, 0)
    assert len(bat_buf) == M2_BATCH_SIZE

    hdr = struct.pack(
        "<4s11I",
        b"SKIN",
        len(skin_vertices),
        ofs_verts,
        len(skin_indices),
        ofs_indices,
        0,
        0,
        1,
        ofs_sub,
        1,
        ofs_bat,
        bone_count_max,
    )
    return hdr + verts_buf + idx_buf + sub_buf + bat_buf


def test_compensate_vertical_height_anchors_roots_and_scales_above() -> None:
    z = np.array([-5.0, 10.0, 20.0, 31.0], dtype=np.float32)
    compensated = compensate_vertical_height(z, anchor_z=10.0, exaggeration=0.55)

    assert compensated.dtype == np.float32
    assert compensated[0] == pytest.approx(-5.0)
    assert compensated[1] == pytest.approx(10.0)
    assert compensated[2] == pytest.approx(10.0 + 10.0 / 0.55, rel=1e-5)
    assert compensated[3] == pytest.approx(10.0 + 21.0 / 0.55, rel=1e-5)

    assert len(compensate_vertical_height(np.zeros(0, dtype=np.float32), anchor_z=0.0)) == 0
    with pytest.raises(ValueError, match="positive"):
        compensate_vertical_height(z, anchor_z=0.0, exaggeration=0.0)


def test_wmo_height_compensation_exempts_mega_cities(tmp_path: Path) -> None:
    wmo_root_fdid = 5100
    wmo_group_fdid = 5101
    root_bytes = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=0, num_groups=1, num_lod=0))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR))
        + wdt_chunk("GFID", struct.pack("<I", wmo_group_fdid))
    )
    # Local triangle with foundation root at z=-2.0 and roof at z=20.0
    verts = struct.pack("<9f", 0.0, 0.0, 20.0, 5.0, 0.0, 20.0, 0.0, 5.0, -2.0)
    group_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", struct.pack("<2B", 0x20, 0))
        + wdt_chunk("MOVI", struct.pack("<3H", 0, 1, 2))
        + wdt_chunk("MOVT", verts),
    )

    storage = _FakeStorage({wmo_root_fdid: root_bytes, wmo_group_fdid: group_bytes})
    listfile = Listfile({})
    placement = placement_of(0)
    pos = (31.5 * (1600.0 / 3.0), 100.0, 48.5 * (1600.0 / 3.0))

    small_wmo = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=101,
        position=pos,
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(40.0, 30.0, 40.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    mega_wmo = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=102,
        position=pos,
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, 0.0, 0.0),
        bounds_max=(MEGA_WMO_EXTENT_YARDS + 50.0, 60.0, 120.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )

    buckets_small = _bake_placements_into_buckets(storage, listfile, {101: small_wmo}, placement, BuildingsStats())  # type: ignore[arg-type]
    pos_small = next(iter(buckets_small.values()))[0][0]
    # Roof (120.0 > anchor 100.0) compensated; root (98.0 <= anchor 100.0) untouched
    assert pos_small[0, 2] == pytest.approx(100.0 + 20.0 / TERRAIN_EXAGGERATION_COMPENSATION, rel=1e-4)
    assert pos_small[2, 2] == pytest.approx(98.0, abs=1e-4)

    buckets_mega = _bake_placements_into_buckets(storage, listfile, {102: mega_wmo}, placement, BuildingsStats())  # type: ignore[arg-type]
    pos_mega = next(iter(buckets_mega.values()))[0][0]
    assert pos_mega[0, 2] == pytest.approx(120.0, abs=1e-4)
    assert pos_mega[2, 2] == pytest.approx(98.0, abs=1e-4)


def test_scan_map_objects_deduplicates_mddf_across_adts() -> None:
    from builders import maid_payload
    from wowmap_import.world import Footprint, Placement

    mddf_a = struct.pack(
        "<II3f3fHH", 7549691, 9001, 100.0, 10.0, 200.0, 0.0, 0.0, 0.0, 1024, MDDF_FLAG_USE_FILEDATAID
    )
    mddf_b = mddf_a + struct.pack(
        "<II3f3fHH", 201936, 9002, 120.0, 15.0, 210.0, 0.0, 0.0, 0.0, 2048, MDDF_FLAG_USE_FILEDATAID
    )
    wdt_bytes = wdt_chunk(
        "MAID",
        maid_payload(
            {
                1 * 64 + 1: [0, 8101, 0, 0, 0, 0, 0, 0],
                1 * 64 + 2: [0, 8102, 0, 0, 0, 0, 0, 0],
            }
        ),
    )
    storage = _FakeStorage({9000: wdt_bytes, 8101: wdt_chunk("MDDF", mddf_a), 8102: wdt_chunk("MDDF", mddf_b)})
    listfile = Listfile({"world/maps/azeroth/azeroth.wdt": 9000})
    placement = Placement(map_id=0, world_x=0, world_y=0, footprint=Footprint(min_x=0, max_x=5, min_y=0, max_y=5))
    stats = BuildingsStats()

    wmo_uid, m2_uid = _scan_map_objects(storage, listfile, 0, "azeroth", placement, stats)  # type: ignore[arg-type]
    assert wmo_uid == {}
    assert stats.mddf_entries == 3
    assert stats.unique_m2s == 2
    assert sorted(m2_uid) == [9001, 9002]


def test_bake_m2_filtering_lod_and_combined_wmb2(tmp_path: Path) -> None:
    # 1) Small/animated-orbit critter: MD20.bounding_box is huge (50 yd), but skin vertices span only 1.0 yd -> skipped!
    small_verts = [
        ((0.0, 0.0, 0.0), (0.0, 0.0)),
        ((1.0, 0.0, 0.0), (1.0, 0.0)),
        ((0.0, 1.0, 0.0), (0.0, 1.0)),
        ((0.0, 0.0, 1.0), (1.0, 1.0)),
    ]
    small_m2_fdid = 10001
    small_skin_fdid = 10002
    small_tex_fdid = 10003
    small_m2 = _build_synthetic_m2(
        small_verts,
        skin_fdids=(small_skin_fdid,),
        texture_fdids=(small_tex_fdid,),
        bbox=(-25.0, -25.0, -25.0, 25.0, 25.0, 25.0),
    )
    small_skin = _build_synthetic_skin(
        (0, 1, 2, 3),
        (0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 2, 3),
    )

    # 2) Billboard M2: large 10x10 quad with only 2 triangles (< 4) -> skipped!
    billboard_m2_fdid = 10011
    billboard_skin_fdid = 10012
    billboard_m2 = _build_synthetic_m2(
        [((0.0, 0.0, 0.0), (0.0, 0.0)), ((10.0, 0.0, 0.0), (1.0, 0.0)), ((0.0, 0.0, 10.0), (0.0, 1.0)), ((10.0, 0.0, 10.0), (1.0, 1.0))],
        skin_fdids=(billboard_skin_fdid,),
        texture_fdids=(),
    )
    billboard_skin = _build_synthetic_skin((0, 1, 2, 3), (0, 1, 2, 1, 3, 2))

    # 3) Valid building/tree M2 with LDV1: LOD0 verts at 0..3, LOD1 verts at 4..7 (boneCountMax=4),
    #    spanning 6.0 yd vertically (above MIN_M2_EXTENT_YARDS = 4.5) and exporting WebP texture.
    tree_m2_fdid = 10021
    tree_skin0_fdid = 10022
    tree_skin1_fdid = 10023
    tree_tex_fdid = 10024
    tree_verts = [
        # LOD0 (unused when LOD1 succeeds)
        ((0.0, 0.0, 0.0), (0.0, 0.0)),
        ((1.0, 0.0, 0.0), (0.0, 0.0)),
        ((0.0, 1.0, 0.0), (0.0, 0.0)),
        ((0.0, 0.0, 1.0), (0.0, 0.0)),
        # LOD1 (boneCountMax = 4): base root at z=-1.0, canopy top at z=8.0
        ((0.0, 0.0, -1.0), (0.0, 0.0)),
        ((6.0, 0.0, 0.0), (1.0, 0.0)),
        ((0.0, 6.0, 0.0), (0.0, 1.0)),
        ((0.0, 0.0, 8.0), (0.5, 0.5)),
    ]
    tree_m2 = _build_synthetic_m2(
        tree_verts,
        skin_fdids=(tree_skin0_fdid, tree_skin1_fdid),
        texture_fdids=(tree_tex_fdid,),
        has_ldv1=True,
    )
    tree_skin1 = _build_synthetic_skin(
        (0, 1, 2, 3),
        (0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 2, 3),
        bone_count_max=4,
    )
    tree_blp = _pack_blp2_raw_bgra(16, 16, (40, 160, 60, 255))

    # 4) Plus 1 WMO in the same ADT so combined WMO + M2 WMB2 tile is verified
    wmo_root_fdid = 20001
    wmo_group_fdid = 20002
    wmo_root = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=0, num_groups=1, num_lod=0))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR))
        + wdt_chunk("GFID", struct.pack("<I", wmo_group_fdid))
    )
    wmo_group = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", struct.pack("<2B", 0x20, 0))
        + wdt_chunk("MOVI", struct.pack("<3H", 0, 1, 2))
        + wdt_chunk("MOVT", struct.pack("<9f", 0.0, 0.0, 5.0, 3.0, 0.0, 5.0, 0.0, 3.0, 5.0)),
    )

    storage = _FakeStorage(
        {
            small_m2_fdid: small_m2,
            small_skin_fdid: small_skin,
            small_tex_fdid: _pack_blp2_raw_bgra(8, 8, (255, 0, 0, 255)),
            billboard_m2_fdid: billboard_m2,
            billboard_skin_fdid: billboard_skin,
            tree_m2_fdid: tree_m2,
            tree_skin1_fdid: tree_skin1,
            tree_tex_fdid: tree_blp,
            wmo_root_fdid: wmo_root,
            wmo_group_fdid: wmo_group,
        }
    )
    listfile = Listfile({})
    placement = placement_of(0)
    pos = (31.5 * (1600.0 / 3.0), 50.0, 48.5 * (1600.0 / 3.0))

    wmo_entries = {
        1: ModfEntry(
            file_data_id=wmo_root_fdid,
            name_path=None,
            unique_id=1,
            position=pos,
            rotation_deg=(0.0, 0.0, 0.0),
            bounds_min=(0.0, 0.0, 0.0),
            bounds_max=(5.0, 5.0, 5.0),
            scale=1.0,
            flags=MODF_FLAG_USE_FILEDATAID,
            doodad_set=0,
            name_set=0,
        )
    }
    m2_entries = {
        2: MddfEntry(small_m2_fdid, None, 2, pos, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID),
        3: MddfEntry(billboard_m2_fdid, None, 3, pos, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID),
        4: MddfEntry(tree_m2_fdid, None, 4, pos, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID),
    }
    assert MIN_M2_EXTENT_YARDS == 4.5

    stats = BuildingsStats(unique_wmos=1, unique_m2s=3)
    buckets = _bake_placements_into_buckets(
        storage,  # type: ignore[arg-type]
        listfile,
        wmo_entries,
        placement,
        stats,
        tiles_dir=tmp_path,
        m2_placements_by_uid=m2_entries,
    )
    written = _write_building_tiles(tmp_path, buckets, placement, stats)

    assert stats.m2_skipped_small == 2
    assert stats.m2_errors == 0
    assert stats.textures_written == 1
    # Small prop's BLP must never be exported when skipped
    assert not (tmp_path / "3d" / "tex" / f"{small_tex_fdid}.webp").exists()
    assert (tmp_path / "3d" / "tex" / f"{tree_tex_fdid}.webp").is_file()

    # Combined WMB2 tile has 1 WMO tri (fdid=0) + 4 M2 tris (fdid=tree_tex_fdid) = 5 tris, 2 batches
    assert len(written) == 1
    assert written[0].triangles == 5
    wmb_bytes = (tmp_path / "3d" / written[0].file).read_bytes()
    assert WMB_HEADER_STRUCT.unpack_from(wmb_bytes, 0) == (b"WMB2", 2, 15, 2)
    assert WMB_BATCH_STRUCT.unpack_from(wmb_bytes, 16) == (0, 0, 3)
    assert WMB_BATCH_STRUCT.unpack_from(wmb_bytes, 16 + WMB_BATCH_STRUCT.size) == (tree_tex_fdid, 3, 12)

    # Check M2 canopy vertex z=8.0 above anchor_z=50.0 is compensated: 50.0 + 8.0 / 0.55
    payload_offset = 16 + 2 * WMB_BATCH_STRUCT.size
    m2_zs = [
        struct.unpack_from("<3f", wmb_bytes, payload_offset + (3 + vi) * WMB_VERTEX_STRIDE)[2]
        for vi in range(12)
    ]
    assert max(m2_zs) == pytest.approx(50.0 + 8.0 / TERRAIN_EXAGGERATION_COMPENSATION, abs=1e-3)
    assert min(m2_zs) == pytest.approx(49.0, abs=1e-3)


def test_export_building_texture_preserve_alpha_keeps_rgba_and_m2_foliage_transparency(tmp_path: Path) -> None:
    tex_dir = tmp_path / "3d" / "tex"
    foliage_img = Image.new("RGBA", (32, 32), (40, 160, 60, 0))
    for y in range(16):
        for x in range(32):
            foliage_img.putpixel((x, y), (40, 160, 60, 255))

    # First export as RGB, then upgrade with preserve_alpha=True -> must overwrite RGB with RGBA & exact alpha
    exported: set[int] = set()
    assert _export_building_texture(foliage_img, tex_dir, 99100, exported, preserve_alpha=False) is True
    webp_path = tex_dir / "99100.webp"
    with Image.open(webp_path) as rgb_img:
        assert rgb_img.mode == "RGB"

    exported_alpha: set[int] = set()
    assert _export_building_texture(foliage_img, tex_dir, 99100, exported_alpha, preserve_alpha=True) is True
    with Image.open(webp_path) as rgba_img:
        assert rgba_img.mode == "RGBA"
        assert rgba_img.size == (32, 32)
        arr = np.asarray(rgba_img)
        assert arr[4, 16, 3] == 255
        assert arr[24, 16, 3] == 0
        # exact=True preserves RGB color underneath transparent pixels (no black halo)
        assert arr[24, 16, 1] > 140

    # Calling again with preserve_alpha=True skips already-RGBA texture on disk
    assert _export_building_texture(foliage_img, tex_dir, 99100, set(), preserve_alpha=True) is False

    # End-to-end M2 bake: submesh 0 uses opaque trunk (blending_mode=0), submesh 1 uses AlphaKey leaves (blending_mode=1)
    trunk_tex_fdid = 99201
    leaves_tex_fdid = 99202
    tree_m2_fdid = 99200
    tree_skin_fdid = 99210

    verts = [
        ((0.0, 0.0, 0.0), (0.0, 0.0)),
        ((6.0, 0.0, 0.0), (1.0, 0.0)),
        ((0.0, 6.0, 0.0), (0.0, 1.0)),
        ((0.0, 0.0, 6.0), (0.0, 0.0)),
        ((6.0, 0.0, 6.0), (1.0, 0.0)),
        ((0.0, 6.0, 6.0), (0.0, 1.0)),
    ]
    m2_bytes = _build_synthetic_m2(
        verts,
        skin_fdids=(tree_skin_fdid,),
        texture_fdids=(trunk_tex_fdid, leaves_tex_fdid),
        tex_lookup=(0, 1),
        materials=((0, 0), (4, 1)),
    )
    submeshes_buf = (
        struct.pack("<10H7f", 0, 0, 0, 0, 0, 6, 0, 0, 0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0)
        + struct.pack("<10H7f", 1, 0, 0, 0, 6, 6, 0, 0, 0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0)
    )
    batches_buf = (
        struct.pack("<Bb11H", 16, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0)
        + struct.pack("<Bb11H", 16, 0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 0, 0)
    )
    ofs_verts = 48
    ofs_indices = ofs_verts + 6 * 2
    ofs_sub = ofs_indices + 12 * 2
    ofs_bat = ofs_sub + 2 * M2_SKIN_SECTION_SIZE
    skin_bytes = (
        struct.pack("<4s11I", b"SKIN", 6, ofs_verts, 12, ofs_indices, 0, 0, 2, ofs_sub, 2, ofs_bat, 0)
        + struct.pack("<6H", 0, 1, 2, 3, 4, 5)
        + struct.pack("<12H", 0, 1, 2, 0, 2, 1, 3, 4, 5, 3, 5, 4)
        + submeshes_buf
        + batches_buf
    )

    # Trunk BLP has alpha=0 specular mask -> exported as RGB; leaves BLP has alpha=0 cutout -> exported as RGBA
    trunk_blp = _pack_blp2_raw_bgra(16, 16, (120, 80, 40, 0))
    leaves_blp = _pack_blp2_raw_bgra(16, 16, (40, 160, 60, 0))
    storage = _FakeStorage(
        {
            tree_m2_fdid: m2_bytes,
            tree_skin_fdid: skin_bytes,
            trunk_tex_fdid: trunk_blp,
            leaves_tex_fdid: leaves_blp,
        }
    )
    placement = placement_of(0)
    pos = (31.5 * (1600.0 / 3.0), 50.0, 48.5 * (1600.0 / 3.0))
    m2_entries = {1: MddfEntry(tree_m2_fdid, None, 1, pos, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID)}
    stats = BuildingsStats(unique_m2s=1)
    _bake_placements_into_buckets(
        storage,  # type: ignore[arg-type]
        Listfile({}),
        {},
        placement,
        stats,
        tiles_dir=tmp_path,
        m2_placements_by_uid=m2_entries,
    )

    assert stats.textures_written == 2
    with Image.open(tex_dir / f"{trunk_tex_fdid}.webp") as trunk_webp:
        assert trunk_webp.mode == "RGB"
    with Image.open(tex_dir / f"{leaves_tex_fdid}.webp") as leaves_webp:
        assert leaves_webp.mode == "RGBA"
        assert np.asarray(leaves_webp)[8, 8, 3] == 0


def test_sunken_valley_rebases_below_sea_level_structures_to_zero(tmp_path: Path) -> None:
    wmo_root_fdid = 5200
    wmo_group_fdid = 5201
    root_bytes = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=0, num_groups=1, num_lod=0))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR))
        + wdt_chunk("GFID", struct.pack("<I", wmo_group_fdid))
    )
    # Local triangle: base at z=0.0, top at z=20.0, foundation root at z=-2.0
    verts = struct.pack("<9f", 0.0, 0.0, 0.0, 5.0, 0.0, 20.0, 0.0, 5.0, -2.0)
    group_bytes = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", struct.pack("<2B", 0x20, 0))
        + wdt_chunk("MOVI", struct.pack("<3H", 0, 1, 2))
        + wdt_chunk("MOVT", verts),
    )

    # M2 tree placed in the same sunken basin (-270.0 yd) with base at z=0.0 and top at z=10.0
    m2_fdid = 5210
    skin_fdid = 5211
    m2_bytes = _build_synthetic_m2(
        [
            ((0.0, 0.0, 0.0), (0.0, 0.0)),
            ((6.0, 0.0, 0.0), (1.0, 0.0)),
            ((0.0, 6.0, 0.0), (0.0, 1.0)),
            ((0.0, 0.0, 10.0), (0.5, 0.5)),
        ],
        skin_fdids=(skin_fdid,),
        texture_fdids=(),
    )
    skin_bytes = _build_synthetic_skin(
        (0, 1, 2, 3),
        (0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 2, 3),
    )

    storage = _FakeStorage(
        {
            wmo_root_fdid: root_bytes,
            wmo_group_fdid: group_bytes,
            m2_fdid: m2_bytes,
            skin_fdid: skin_bytes,
        }
    )
    listfile = Listfile({})
    placement = placement_of(1)  # Kalimdor (z_offset = 0.0, Shimmering Flats)
    pos_sunken = (31.5 * (1600.0 / 3.0), -270.0, 48.5 * (1600.0 / 3.0))

    small_sunken_wmo = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=201,
        position=pos_sunken,
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, -272.0, 0.0),
        bounds_max=(40.0, -250.0, 40.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    sunken_m2 = MddfEntry(m2_fdid, None, 202, pos_sunken, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID)

    # Non-mega WMO at -270.0 yd: rebased to 0.0, top scaled 1:1 above 0.0, root untouched at -2.0
    buckets_wmo = _bake_placements_into_buckets(storage, listfile, {201: small_sunken_wmo}, placement, BuildingsStats())  # type: ignore[arg-type]
    pos_wmo = next(iter(buckets_wmo.values()))[0][0]
    assert pos_wmo[0, 2] == pytest.approx(0.0, abs=1e-4)
    assert pos_wmo[1, 2] == pytest.approx(20.0 / TERRAIN_EXAGGERATION_COMPENSATION, rel=1e-4)
    assert pos_wmo[2, 2] == pytest.approx(-2.0, abs=1e-4)

    # Sunken M2 at -270.0 yd: base sits cleanly at 0.0, top scaled 1:1 above 0.0
    buckets_m2 = _bake_placements_into_buckets(
        storage,  # type: ignore[arg-type]
        listfile,
        {},
        placement,
        BuildingsStats(),
        m2_placements_by_uid={202: sunken_m2},
    )
    pos_m2 = next(iter(buckets_m2.values()))[0][0]
    assert pos_m2[:, 2].min() == pytest.approx(0.0, abs=1e-4)
    assert pos_m2[:, 2].max() == pytest.approx(10.0 / TERRAIN_EXAGGERATION_COMPENSATION, rel=1e-4)

    # Mega-WMO completely below sea level (bounds_max[1] < 0) is also rebased, without vertical boost
    mega_sunken_wmo = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=203,
        position=pos_sunken,
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, -272.0, 0.0),
        bounds_max=(MEGA_WMO_EXTENT_YARDS + 50.0, -250.0, 120.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    buckets_mega_sunken = _bake_placements_into_buckets(storage, listfile, {203: mega_sunken_wmo}, placement, BuildingsStats())  # type: ignore[arg-type]
    pos_mega_sunken = next(iter(buckets_mega_sunken.values()))[0][0]
    assert pos_mega_sunken[0, 2] == pytest.approx(0.0, abs=1e-4)
    assert pos_mega_sunken[1, 2] == pytest.approx(20.0, abs=1e-4)
    assert pos_mega_sunken[2, 2] == pytest.approx(-2.0, abs=1e-4)

    # Partially submerged mega-WMO (bounds_max[1] >= 0) stays at world elevation (not rebased)
    mega_partial_wmo = ModfEntry(
        file_data_id=wmo_root_fdid,
        name_path=None,
        unique_id=204,
        position=(31.5 * (1600.0 / 3.0), -5.0, 48.5 * (1600.0 / 3.0)),
        rotation_deg=(0.0, 0.0, 0.0),
        bounds_min=(0.0, -7.0, 0.0),
        bounds_max=(MEGA_WMO_EXTENT_YARDS + 50.0, 15.0, 120.0),
        scale=1.0,
        flags=MODF_FLAG_USE_FILEDATAID,
        doodad_set=0,
        name_set=0,
    )
    buckets_mega_partial = _bake_placements_into_buckets(storage, listfile, {204: mega_partial_wmo}, placement, BuildingsStats())  # type: ignore[arg-type]
    pos_mega_partial = next(iter(buckets_mega_partial.values()))[0][0]
    assert pos_mega_partial[0, 2] == pytest.approx(-5.0, abs=1e-4)
    assert pos_mega_partial[1, 2] == pytest.approx(15.0, abs=1e-4)
    assert pos_mega_partial[2, 2] == pytest.approx(-7.0, abs=1e-4)


def test_foliage_m2_is_skipped_from_wmb_while_alpha_props_and_buildings_stay_clean(tmp_path: Path) -> None:
    assert WMB_BATCH_FLAG_FOLIAGE == 0x80000000

    # 1) Real foliage M2 (tree): submesh 0 opaque trunk (blend=0), submesh 1 AlphaKey leaves (blend=1)
    trunk_tex_fdid = 91001
    leaves_tex_fdid = 91002
    foliage_m2_fdid = 91010
    foliage_skin_fdid = 91011
    tree_verts = [
        ((0.0, 0.0, 0.0), (0.0, 0.0)),
        ((6.0, 0.0, 0.0), (1.0, 0.0)),
        ((0.0, 6.0, 0.0), (0.0, 1.0)),
        ((0.0, 0.0, 6.0), (0.0, 0.0)),
        ((6.0, 0.0, 6.0), (1.0, 0.0)),
        ((0.0, 6.0, 6.0), (0.0, 1.0)),
    ]
    foliage_m2 = _build_synthetic_m2(
        tree_verts,
        skin_fdids=(foliage_skin_fdid,),
        texture_fdids=(trunk_tex_fdid, leaves_tex_fdid),
        tex_lookup=(0, 1),
        materials=((0, 0), (4, 1)),
    )
    foliage_skin = (
        struct.pack("<4s11I", b"SKIN", 6, 48, 12, 60, 0, 0, 2, 84, 2, 180, 0)
        + struct.pack("<6H", 0, 1, 2, 3, 4, 5)
        + struct.pack("<12H", 0, 1, 2, 0, 2, 1, 3, 4, 5, 3, 5, 4)
        + struct.pack("<10H7f", 0, 0, 0, 0, 0, 6, 0, 0, 0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0)
        + struct.pack("<10H7f", 1, 0, 0, 0, 6, 6, 0, 0, 0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0)
        + struct.pack("<Bb11H", 16, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0)
        + struct.pack("<Bb11H", 16, 0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 0, 0)
    )

    # 2) Non-foliage alpha prop (lamp post): AlphaKey glass (blend=1), must stay in WMB2 without foliage flag
    lamp_tex_fdid = 91005
    lamp_m2_fdid = 91040
    lamp_skin_fdid = 91041
    lamp_m2 = _build_synthetic_m2(
        [
            ((0.0, 0.0, 0.0), (0.0, 0.0)),
            ((6.0, 0.0, 0.0), (1.0, 0.0)),
            ((0.0, 6.0, 0.0), (0.0, 1.0)),
            ((0.0, 0.0, 6.0), (0.5, 0.5)),
        ],
        skin_fdids=(lamp_skin_fdid,),
        texture_fdids=(lamp_tex_fdid,),
        tex_lookup=(0,),
        materials=((4, 1),),
    )
    lamp_skin = _build_synthetic_skin(
        (0, 1, 2, 3),
        (0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 2, 3),
    )

    # 3) Opaque M2 (tent/prop): single opaque material (blend=0)
    tent_tex_fdid = 91003
    tent_m2_fdid = 91020
    tent_skin_fdid = 91021
    tent_m2 = _build_synthetic_m2(
        [
            ((0.0, 0.0, 0.0), (0.0, 0.0)),
            ((6.0, 0.0, 0.0), (1.0, 0.0)),
            ((0.0, 6.0, 0.0), (0.0, 1.0)),
            ((0.0, 0.0, 6.0), (0.5, 0.5)),
        ],
        skin_fdids=(tent_skin_fdid,),
        texture_fdids=(tent_tex_fdid,),
        tex_lookup=(0,),
        materials=((0, 0),),
    )
    tent_skin = _build_synthetic_skin(
        (0, 1, 2, 3),
        (0, 1, 2, 0, 1, 3, 1, 2, 3, 0, 2, 3),
    )

    # 4) WMO building
    wmo_tex_fdid = 91004
    wmo_root_fdid = 91030
    wmo_group_fdid = 91031
    wmo_root = (
        wdt_chunk("MVER", struct.pack("<I", 17))
        + wdt_chunk("MOHD", _pack_mohd(num_textures=1, num_groups=1, num_lod=0))
        + wdt_chunk("MOMT", _pack_momt(texture_1=wmo_tex_fdid))
        + wdt_chunk("MOGI", _pack_mogi(WMO_GROUP_FLAG_EXTERIOR))
        + wdt_chunk("GFID", struct.pack("<I", wmo_group_fdid))
    )
    wmo_group = _pack_mogp(
        WMO_GROUP_FLAG_EXTERIOR,
        wdt_chunk("MOPY", struct.pack("<2B", 0x20, 0))
        + wdt_chunk("MOVI", struct.pack("<3H", 0, 1, 2))
        + wdt_chunk("MOVT", struct.pack("<9f", 0.0, 0.0, 5.0, 3.0, 0.0, 5.0, 0.0, 3.0, 5.0)),
    )

    storage = _FakeStorage(
        {
            foliage_m2_fdid: foliage_m2,
            foliage_skin_fdid: foliage_skin,
            lamp_m2_fdid: lamp_m2,
            lamp_skin_fdid: lamp_skin,
            tent_m2_fdid: tent_m2,
            tent_skin_fdid: tent_skin,
            wmo_root_fdid: wmo_root,
            wmo_group_fdid: wmo_group,
            trunk_tex_fdid: _pack_blp2_raw_bgra(16, 16, (120, 80, 40, 255)),
            leaves_tex_fdid: _pack_blp2_raw_bgra(16, 16, (40, 160, 60, 128)),
            lamp_tex_fdid: _pack_blp2_raw_bgra(16, 16, (255, 220, 100, 128)),
            tent_tex_fdid: _pack_blp2_raw_bgra(16, 16, (180, 160, 120, 255)),
            wmo_tex_fdid: _pack_blp2_raw_bgra(16, 16, (150, 140, 130, 255)),
        }
    )
    placement = placement_of(0)
    pos = (31.5 * (1600.0 / 3.0), 50.0, 48.5 * (1600.0 / 3.0))
    wmo_entries = {
        1: ModfEntry(
            file_data_id=wmo_root_fdid,
            name_path=None,
            unique_id=1,
            position=pos,
            rotation_deg=(0.0, 0.0, 0.0),
            bounds_min=(0.0, 0.0, 0.0),
            bounds_max=(5.0, 5.0, 5.0),
            scale=1.0,
            flags=MODF_FLAG_USE_FILEDATAID,
            doodad_set=0,
            name_set=0,
        )
    }
    m2_entries = {
        2: MddfEntry(foliage_m2_fdid, None, 2, pos, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID),
        3: MddfEntry(tent_m2_fdid, None, 3, pos, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID),
        4: MddfEntry(lamp_m2_fdid, None, 4, pos, (0.0, 0.0, 0.0), 1.0, MDDF_FLAG_USE_FILEDATAID),
    }

    listfile = Listfile(
        {
            "world/azeroth/elwynn/passivedoodads/trees/elwynntreecanopy01.m2": foliage_m2_fdid,
            "world/generic/human/passive doodads/lamps/lampost01.m2": lamp_m2_fdid,
            "world/generic/human/passive doodads/tents/tent01.m2": tent_m2_fdid,
        }
    )

    stats = BuildingsStats(unique_wmos=1, unique_m2s=3)
    buckets = _bake_placements_into_buckets(
        storage,  # type: ignore[arg-type]
        listfile,
        wmo_entries,
        placement,
        stats,
        tiles_dir=tmp_path,
        m2_placements_by_uid=m2_entries,
    )
    written = _write_building_tiles(tmp_path, buckets, placement, stats)
    assert len(written) == 1
    assert stats.textures_written == 3

    # Tree textures are skipped; lamp, tent, and WMO textures are exported
    tex_dir = tmp_path / "3d" / "tex"
    for fdid in (trunk_tex_fdid, leaves_tex_fdid):
        assert not (tex_dir / f"{fdid}.webp").exists()
    for fdid in (lamp_tex_fdid, tent_tex_fdid, wmo_tex_fdid):
        assert (tex_dir / f"{fdid}.webp").is_file()
        assert not (tex_dir / f"{fdid | WMB_BATCH_FLAG_FOLIAGE}.webp").exists()

    wmb_bytes = (tmp_path / "3d" / written[0].file).read_bytes()
    _, _, _, batch_count = WMB_HEADER_STRUCT.unpack_from(wmb_bytes, 0)
    assert batch_count == 3
    batch_fdids = [
        WMB_BATCH_STRUCT.unpack_from(wmb_bytes, 16 + idx * WMB_BATCH_STRUCT.size)[0]
        for idx in range(batch_count)
    ]
    assert batch_fdids == [
        tent_tex_fdid,
        wmo_tex_fdid,
        lamp_tex_fdid,
    ]
    for fdid in batch_fdids:
        assert (fdid & WMB_BATCH_FLAG_FOLIAGE) == 0
