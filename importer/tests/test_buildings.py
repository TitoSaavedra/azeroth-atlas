"""Unit tests for low-poly 3D building baking (`buildings.py`) and `buildings` CLI subcommand (`cli.py`)."""

from __future__ import annotations

import json
import struct
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
from builders import wdt_chunk

from wowmap_import.buildings import (
    DEFAULT_CLUSTER_CELL_YARDS,
    FALLBACK_MATERIAL_RGB,
    WMB_HEADER_STRUCT,
    WMB_MAGIC,
    WMB_VERTEX_STRIDE,
    WMB_VERSION,
    WMO_GROUP_FLAG_EXTERIOR_LIT,
    BuildingsStats,
    BuildingsTileEntry,
    _bake_placements_into_buckets,
    _scan_map_modf,
    _select_exterior_group_indices,
    _write_building_tiles,
    compute_flat_face_normals,
    encode_wmb,
    simplify_mesh_clustering,
    update_buildings_index,
)
from wowmap_import.cli import build_parser
from wowmap_import.world import WORLD_SIZE_ADT, placement_of
from wowread.errors import MissingFileError
from wowread.listfile import Listfile
from wowread.wmo import (
    MODF_FLAG_USE_FILEDATAID,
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


def _pack_mogp(flags: int, subchunks: bytes) -> bytes:
    """Wrap subchunks inside a `MOGP` chunk with a 68-byte header."""
    header = bytearray(68)
    struct.pack_into("<I", header, 8, flags)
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


def test_simplify_mesh_clustering_merges_vertices_and_drops_degenerates() -> None:
    # Vertices 0 & 1 fall inside voxel (0, 0, 0); vertex 2 in (2, 0, 0); vertex 3 in (0, 2, 0).
    vertices = np.array(
        [
            [0.0, 0.0, 0.0],
            [0.4, 0.2, 0.0],
            [5.0, 0.0, 0.0],
            [0.0, 5.0, 0.0],
        ],
        dtype=np.float32,
    )
    # Tri 0 collapses (0, 1, 2) -> two vertices share cell (0,0,0), degenerate!
    # Tri 1 stays valid: (0, 2, 3) -> 3 distinct cells.
    triangles = np.array([[0, 1, 2], [0, 2, 3]], dtype=np.uint32)
    material_ids = np.array([4, 9], dtype=np.uint8)

    s_verts, s_tris, s_mats = simplify_mesh_clustering(
        vertices,
        triangles,
        material_ids,
        cell_yards=DEFAULT_CLUSTER_CELL_YARDS,
    )

    assert s_verts.dtype == np.float32
    assert s_tris.dtype == np.uint32
    assert s_mats.dtype == np.uint8
    assert len(s_verts) == 3
    assert len(s_tris) == 1
    assert s_mats.tolist() == [9]
    # Merged cell mean of [0,0,0] and [0.4,0.2,0] is [0.2, 0.1, 0.0]
    merged_cell = s_verts[s_tris[0, 0]]
    np.testing.assert_allclose(merged_cell, [0.2, 0.1, 0.0], atol=1e-5)

    with pytest.raises(ValueError, match="positive"):
        simplify_mesh_clustering(vertices, triangles, material_ids, cell_yards=0.0)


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
        np.zeros((0, 3), dtype=np.float32),
        np.zeros((0, 3), dtype=np.uint8),
    )
    assert len(empty) == 16
    assert WMB_HEADER_STRUCT.unpack(empty) == (WMB_MAGIC, WMB_VERSION, 0, 0)

    positions = np.array(
        [[0.5, 0.25, 120.5], [0.51, 0.25, 120.5], [0.5, 0.26, 125.0]],
        dtype=np.float32,
    )
    normals = np.array(
        [[0.0, 0.0, 2.0], [-1.0, -1.0, 0.0], [0.0, 0.0, 0.0]],
        dtype=np.float32,
    )
    colors = np.array(
        [[200, 180, 160], [100, 110, 120], [152, 148, 140]],
        dtype=np.uint8,
    )

    blob = encode_wmb(positions, normals, colors)
    assert len(blob) == 16 + 3 * WMB_VERTEX_STRIDE

    magic, version, vcount, flags = WMB_HEADER_STRUCT.unpack_from(blob, 0)
    assert magic == b"WMB1"
    assert version == 1
    assert vcount == 3
    assert flags == 0

    vertex_fmt = struct.Struct("<3f4b4B")
    assert vertex_fmt.size == WMB_VERTEX_STRIDE

    v0 = vertex_fmt.unpack_from(blob, 16)
    assert v0[0:3] == pytest.approx((0.5, 0.25, 120.5), rel=1e-6)
    assert v0[3:7] == (0, 0, 127, 0)
    assert v0[7:10] == (200, 180, 160)

    v1 = vertex_fmt.unpack_from(blob, 16 + WMB_VERTEX_STRIDE)
    expected_diag = round(-127.0 / np.sqrt(2.0))
    assert v1[3:6] == (expected_diag, expected_diag, 0)

    # Zero-length normal falls back to +Z (0, 0, 127)
    v2 = vertex_fmt.unpack_from(blob, 16 + 2 * WMB_VERTEX_STRIDE)
    assert v2[3:6] == (0, 0, 127)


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
    assert loaded == {"version": 1, "tiles": merged}

    # Re-baking map 0 with updated tile replaces map 0 only and keeps Kalimdor intact
    ek_tiles_v2 = [
        BuildingsTileEntry(wx=81, wy=64, file="81_64.wmb", triangles=50, bytes=3016),
    ]
    merged_v2 = update_buildings_index(index_path, ek_tiles_v2, replace_rect=placement_of(0).world_rect())
    assert [(t["wx"], t["wy"]) for t in merged_v2] == [(28, 45), (30, 50), (81, 64)]


def test_select_exterior_group_indices_supports_exterior_lit_and_fallback() -> None:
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
            WmoGroupInfo(flags=WMO_GROUP_FLAG_EXTERIOR_LIT, bounds_min=(0, 0, 0), bounds_max=(1, 1, 1), name_offset=-1),
        ),
        group_fdids=(),
    )
    assert _select_exterior_group_indices(root_mixed) == [0, 2]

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
    assert _select_exterior_group_indices(root_interior_only) == [0, 1]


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

    buckets = _bake_placements_into_buckets(storage, listfile, {777: entry}, placement, stats)  # type: ignore[arg-type]
    written = _write_building_tiles(tmp_path, buckets, placement, stats)

    assert stats.wmo_groups == 1
    assert stats.triangles_in == 1
    assert stats.triangles_out == 1
    assert stats.texture_errors == 1
    assert stats.wmb_tiles_written == 1
    assert len(written) == 1

    expected_wx = 28 + placement.world_x
    expected_wy = 25 + placement.world_y
    tile = written[0]
    assert (tile.wx, tile.wy) == (expected_wx, expected_wy)
    assert tile.file == f"{expected_wx}_{expected_wy}.wmb"
    assert tile.bytes == 16 + 3 * WMB_VERTEX_STRIDE

    wmb_bytes = (tmp_path / "3d" / tile.file).read_bytes()
    assert len(wmb_bytes) == tile.bytes
    x0, y0, z0, nx0, ny0, nz0, _, r0, g0, b0, _ = struct.unpack_from("<3f4b4B", wmb_bytes, 16)
    assert x0 == pytest.approx((28.5 + placement.world_x) / WORLD_SIZE_ADT, rel=1e-5)
    assert y0 == pytest.approx((25.5 + placement.world_y) / WORLD_SIZE_ADT, rel=1e-5)
    # 220.0 + 50.0 - min_terrain_z (200.0) = 70.0 yards
    assert z0 == pytest.approx(70.0, abs=1e-3)
    assert (nx0, ny0, nz0) == (0, 0, 127)
    assert (r0, g0, b0) == FALLBACK_MATERIAL_RGB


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
