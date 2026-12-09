"""Unit tests for the `WMSH` near-camera foliage mesh format and WebP atlas encoder."""

from __future__ import annotations

import io
import json
import struct

import numpy as np
import pytest
from PIL import Image

from wowmap_import.cli import build_parser
from wowmap_import.foliage_import import write_foliage_tiles
from wowmap_import.foliage_mesh import (
    WMSH_FLAG_ATLAS_CELL_UV,
    WMSH_FLAG_INDEX_U32,
    WMSH_HEADER_SIZE,
    WMSH_MAGIC,
    WMSH_MAX_ATLAS_SIZE,
    WMSH_VERSION,
    WMSH_VERTEX_SIZE,
    encode_species_atlas_webp,
    pack_wmesh,
    parse_wmesh,
)
from wowmap_import.impostor import SpeciesMesh


def _synthetic_mesh(
    *,
    repeat_vertices: bool = False,
    vertex_count_override: int | None = None,
) -> SpeciesMesh:
    """Create a synthetic `SpeciesMesh` for packing and round-trip tests."""
    if vertex_count_override is not None:
        # Build unique vertices exceeding uint16 range
        count = vertex_count_override
        idx = np.arange(count, dtype=np.float32)
        positions = np.stack([idx * 0.01, np.sin(idx), np.cos(idx)], axis=1).astype(np.float32)
        uvs = np.stack([idx / max(1, count), (idx % 100) / 100.0], axis=1).astype(np.float32)
        normals = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (count, 1))
        colors = np.ones((count, 3), dtype=np.float32)
        ao = np.full(count, 0.75, dtype=np.float32)
    elif repeat_vertices:
        # 2 triangles sharing 2 vertices (6 corners -> 4 unique vertices)
        positions = np.array(
            [
                [0.0, 0.0, 0.0],
                [2.0, 0.0, 0.0],
                [0.0, 2.0, 4.0],
                [2.0, 0.0, 0.0],
                [2.0, 2.0, 4.0],
                [0.0, 2.0, 4.0],
            ],
            dtype=np.float32,
        )
        uvs = np.array(
            [
                [0.0, 0.0],
                [1.0, 0.0],
                [0.0, 1.0],
                [1.0, 0.0],
                [1.0, 1.0],
                [0.0, 1.0],
            ],
            dtype=np.float32,
        )
        normals = np.array(
            [
                [0.0, -1.0, 0.0],
                [0.5, 0.5, 0.7071],
                [-0.5, 0.5, 0.7071],
                [0.5, 0.5, 0.7071],
                [0.0, 0.0, 1.0],
                [-0.5, 0.5, 0.7071],
            ],
            dtype=np.float32,
        )
        colors = np.array(
            [
                [1.0, 1.0, 1.0],
                [0.5, 0.75, 1.0],
                [0.2, 0.4, 0.6],
                [0.5, 0.75, 1.0],
                [0.8, 0.8, 0.8],
                [0.2, 0.4, 0.6],
            ],
            dtype=np.float32,
        )
        ao = np.array([0.0, 0.5, 1.0, 0.5, 0.25, 1.0], dtype=np.float32)
    else:
        positions = np.array(
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 5.0]],
            dtype=np.float32,
        )
        uvs = np.array([[0.1, 0.2], [0.9, 0.2], [0.5, 0.8]], dtype=np.float32)
        normals = np.array([[0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, -1.0, 0.0]], dtype=np.float32)
        colors = np.array([[1.0, 0.5, 0.0], [0.0, 1.0, 0.5], [0.25, 0.5, 0.75]], dtype=np.float32)
        ao = np.array([0.0, 0.5, 1.0], dtype=np.float32)

    atlas = Image.new("RGBA", (32, 32), (40, 160, 60, 200))
    return SpeciesMesh(
        positions=positions,
        uvs=uvs,
        normals=normals,
        colors=colors,
        ao=ao,
        atlas=atlas,
        bounds={"height": 5.0, "radius": 1.5, "centerZ": 2.5, "halfExtent": 3.0},
        triangles=int(positions.shape[0] // 3),
    )


def test_pack_and_parse_roundtrip_quantization_and_deduplication() -> None:
    """Packing deduplicates identical vertices and preserves positions, UVs, normals, AO and colors."""
    mesh = _synthetic_mesh(repeat_vertices=True)
    payload = pack_wmesh(
        mesh,
        half_extent_yards=4.25,
        center_z_yards=2.5,
        height_yards=5.0,
    )
    parsed = parse_wmesh(payload)

    assert parsed.version == WMSH_VERSION
    assert parsed.flags == 0
    assert parsed.half_extent_yards == pytest.approx(4.25)
    assert parsed.center_z_yards == pytest.approx(2.5)
    assert parsed.height_yards == pytest.approx(5.0)
    assert parsed.positions.shape == (4, 3)
    assert parsed.indices.dtype == np.uint16
    assert parsed.indices.shape == (6,)
    assert len(payload) == WMSH_HEADER_SIZE + 4 * WMSH_VERTEX_SIZE + 6 * 2

    # Reconstruct triangle corners from deduplicated vertices and indices
    reconstructed_pos = parsed.positions[parsed.indices]
    reconstructed_uv = parsed.uvs[parsed.indices]
    reconstructed_normals = parsed.normals[parsed.indices]
    reconstructed_ao = parsed.ao[parsed.indices]
    reconstructed_colors = parsed.colors[parsed.indices]

    assert np.allclose(reconstructed_pos, mesh.positions, atol=1e-6)
    assert np.allclose(reconstructed_uv, mesh.uvs, atol=1e-6)
    assert np.allclose(reconstructed_normals, mesh.normals, atol=1.0 / 127.0 + 1e-6)
    assert np.allclose(reconstructed_ao, mesh.ao, atol=1.0 / 255.0 + 1e-6)
    assert np.all(reconstructed_colors[:, 3] == 255)


def test_pack_switches_to_uint32_indices_above_65535_vertices() -> None:
    """Meshes with >65535 unique vertices set `WMSH_FLAG_INDEX_U32` and emit uint32 indices."""
    mesh = _synthetic_mesh(vertex_count_override=65538)
    payload = pack_wmesh(mesh, half_extent_yards=8.0, center_z_yards=4.0, height_yards=8.0)
    parsed = parse_wmesh(payload)

    assert parsed.flags == WMSH_FLAG_INDEX_U32
    assert parsed.atlas_grid == 1
    assert parsed.positions.shape[0] == 65538
    assert parsed.indices.dtype == np.uint32
    assert parsed.indices.shape == (65538,)
    assert len(payload) == WMSH_HEADER_SIZE + 65538 * WMSH_VERTEX_SIZE + 65538 * 4


def test_pack_and_parse_tiled_atlas_cell_uvs_and_out_of_range_uvs() -> None:
    """Multi-cell meshes set `WMSH_FLAG_ATLAS_CELL_UV`, store `atlas_grid` and cell indices, and keep raw UVs."""
    base = _synthetic_mesh(repeat_vertices=True)
    raw_uvs = np.array(
        [
            [-0.5, 0.0],
            [2.25, 0.0],
            [-0.5, 1.75],
            [0.0, -1.0],
            [1.5, 2.5],
            [0.0, 2.5],
        ],
        dtype=np.float32,
    )
    uv_cells = np.array([0, 0, 0, 2, 2, 2], dtype=np.uint8)
    mesh = SpeciesMesh(
        positions=base.positions,
        uvs=raw_uvs,
        normals=base.normals,
        colors=base.colors,
        ao=base.ao,
        atlas=base.atlas,
        bounds=base.bounds,
        triangles=base.triangles,
        atlas_grid=2,
        uv_cells=uv_cells,
    )
    payload = pack_wmesh(mesh, half_extent_yards=4.25, center_z_yards=2.5, height_yards=5.0)
    parsed = parse_wmesh(payload)
    assert parsed.flags == WMSH_FLAG_ATLAS_CELL_UV
    assert parsed.atlas_grid == 2
    assert np.allclose(parsed.uvs[parsed.indices], raw_uvs, atol=1e-6)
    assert np.array_equal(parsed.colors[parsed.indices, 3], uv_cells)

    bad_grid = bytearray(payload)
    struct.pack_into("<I", bad_grid, 28, 1)
    with pytest.raises(ValueError, match="atlas_grid"):
        parse_wmesh(bytes(bad_grid))


def test_parse_wmesh_rejects_corrupt_inputs() -> None:
    """Invalid magic, version, flags, truncated bytes, or out-of-range indices raise ValueError."""
    valid = bytearray(pack_wmesh(_synthetic_mesh(), half_extent_yards=3.0, center_z_yards=2.5, height_yards=5.0))

    with pytest.raises(ValueError, match="at least"):
        parse_wmesh(bytes(valid[:16]))

    bad_magic = bytearray(valid)
    bad_magic[0:4] = b"NOPE"
    with pytest.raises(ValueError, match="magic"):
        parse_wmesh(bytes(bad_magic))

    bad_version = bytearray(valid)
    struct.pack_into("<H", bad_version, 4, WMSH_VERSION + 1)
    with pytest.raises(ValueError, match="version"):
        parse_wmesh(bytes(bad_version))

    bad_flags = bytearray(valid)
    struct.pack_into("<H", bad_flags, 6, 0x0004)
    with pytest.raises(ValueError, match="flags"):
        parse_wmesh(bytes(bad_flags))

    with pytest.raises(ValueError, match="length"):
        parse_wmesh(bytes(valid[:-1]))

    bad_index = bytearray(valid)
    struct.pack_into("<H", bad_index, len(bad_index) - 2, 99)
    with pytest.raises(ValueError, match="exceeds"):
        parse_wmesh(bytes(bad_index))


def test_encode_species_atlas_webp_resizes_and_preserves_alpha() -> None:
    """Oversized atlases scale down proportionally to `max_size` while keeping RGBA alpha."""
    large = Image.new("RGBA", (1024, 512), (30, 120, 45, 0))
    for y in range(256):
        for x in range(512):
            large.putpixel((x, y), (30, 120, 45, 220))

    webp_bytes = encode_species_atlas_webp(large)
    decoded = Image.open(io.BytesIO(webp_bytes))
    assert decoded.format == "WEBP"
    assert decoded.mode == "RGBA"
    assert decoded.size == (WMSH_MAX_ATLAS_SIZE, WMSH_MAX_ATLAS_SIZE // 2)
    alpha = decoded.getchannel("A")
    extrema = alpha.getextrema()
    assert extrema[0] == 0
    assert extrema[1] >= 210


def test_write_foliage_tiles_and_cli_mesh_flags(tmp_path) -> None:
    """Index records `hasMeshes` and the CLI supports `--meshes --no-atlas` and `--meshes-only`."""
    write_foliage_tiles(
        tmp_path,
        {},
        [],
        views_per_side=8,
        tile_size=128,
        max_layers=2048,
        has_meshes=True,
    )
    index = json.loads((tmp_path / "foliage" / "index.json").read_text(encoding="utf-8"))
    assert index["hasMeshes"] is True

    args_meshes = build_parser().parse_args(["foliage", "--all", "--no-db", "--meshes", "--no-atlas", "--workers", "4"])
    assert args_meshes.meshes is True
    assert args_meshes.atlas is False
    assert args_meshes.workers == 4

    args_only = build_parser().parse_args(["foliage", "--all", "--no-db", "--meshes-only"])
    assert args_only.meshes_only is True
