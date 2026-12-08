"""Unit tests for the pure impostor math and mip generation."""

from __future__ import annotations

import numpy as np
import pytest

from PIL import Image

from wowmap_import.impostor import _combine_textures, _vertex_ao, alpha_weighted_mips, card_basis, hemi_decode


def test_hemi_center_points_up() -> None:
    """The centre of the upper-hemisphere atlas points straight up (+Z)."""
    direction = hemi_decode(np.array([0.5, 0.5]))
    assert direction == pytest.approx([0.0, 0.0, 1.0])


def test_hemi_border_is_the_horizon() -> None:
    """The four atlas corners map to the cardinal horizontal directions."""
    assert hemi_decode(np.array([1.0, 0.0])) == pytest.approx([1.0, 0.0, 0.0])
    assert hemi_decode(np.array([0.0, 0.0])) == pytest.approx([0.0, -1.0, 0.0])
    assert hemi_decode(np.array([0.0, 1.0])) == pytest.approx([-1.0, 0.0, 0.0])
    assert hemi_decode(np.array([1.0, 1.0])) == pytest.approx([0.0, 1.0, 0.0])


def test_card_basis_is_orthonormal() -> None:
    """The card basis is right-handed and orthonormal."""
    right, up = card_basis(np.array([0.0, 1.0, 0.0]))
    assert float(np.dot(right, up)) == pytest.approx(0.0)
    assert float(np.linalg.norm(right)) == pytest.approx(1.0)
    assert float(np.linalg.norm(up)) == pytest.approx(1.0)
    assert np.cross(right, up) == pytest.approx([0.0, 1.0, 0.0])


def test_card_basis_handles_the_top_view() -> None:
    """A straight-down view has no horizontal right vector and falls back to +X."""
    right, up = card_basis(np.array([0.0, 0.0, 1.0]))
    assert np.allclose(right, [1.0, 0.0, 0.0])
    assert np.allclose(up, [0.0, 1.0, 0.0])


def test_alpha_weighted_mips_preserve_shapes_and_transparency() -> None:
    """Mips halve each level and surface data is weighted by albedo alpha."""
    albedo = np.zeros((4, 4, 4), dtype=np.uint8)
    albedo[0, 0] = [255, 0, 0, 255]
    albedo[0, 1] = [255, 0, 0, 255]
    surface = np.zeros((4, 4, 4), dtype=np.uint8)
    surface[..., 0] = 128
    surface[..., 1] = 128
    surface[..., 2] = 255
    surface[..., 3] = 255
    albedo_levels, surface_levels = alpha_weighted_mips(albedo, surface)
    assert [level.shape for level in albedo_levels] == [(4, 4, 4), (2, 2, 4), (1, 1, 4)]
    assert [level.shape for level in surface_levels] == [(4, 4, 4), (2, 2, 4), (1, 1, 4)]
    # The 2x2 reduction averages two opaque red pixels with two transparent ones.
    assert int(albedo_levels[1][0, 0, 3]) == pytest.approx(127, abs=1)
    assert int(albedo_levels[1][0, 0, 0]) == 255
    # The surface normal is still encoded around 0.5 (neutral).
    assert int(surface_levels[1][0, 0, 0]) == pytest.approx(128, abs=1)


def test_combine_textures_preserves_out_of_range_uvs_for_single_texture() -> None:
    """A single-texture mesh (`grid == 1`) preserves raw UVs outside `[0, 1]` for hardware repeat."""
    textures = {10: Image.new("RGBA", (4, 4), (0, 255, 0, 255))}
    tri_fdids = np.array([10, 10], dtype=np.uint32)
    tri_uvs = np.array(
        [
            [[-1.25, 0.0], [2.5, 0.0], [0.5, 3.75]],
            [[0.1, -0.5], [1.9, 1.4], [0.2, 0.8]],
        ],
        dtype=np.float32,
    )
    atlas, uvs, grid, tri_cells = _combine_textures(tri_uvs, tri_fdids, textures)
    assert atlas.size == (4, 4)
    assert grid == 1
    assert np.allclose(uvs, tri_uvs)
    assert np.array_equal(tri_cells, np.array([0, 0], dtype=np.uint8))


def test_combine_textures_grows_the_grid_for_five_textures() -> None:
    """Five textures use a 3x3 grid, preserve unclipped UVs, and record per-triangle cell indices."""
    textures = {fdid: Image.new("RGBA", (4, 4), (fdid * 10, 0, 0, 255)) for fdid in range(1, 6)}
    tri_fdids = np.array([1, 2, 3, 4, 5], dtype=np.uint32)
    tri_uvs = np.full((5, 3, 2), 1.5, dtype=np.float32)
    atlas, uvs, grid, tri_cells = _combine_textures(tri_uvs, tri_fdids, textures)
    assert atlas.size == (12, 12)
    assert grid == 3
    assert np.allclose(uvs, tri_uvs)
    # Texture 5 is the fifth unique id: column 1, row 1 -> cell 1 * 3 + 1 = 4.
    assert tri_cells.tolist() == [0, 1, 2, 3, 4]


def test_combine_textures_supports_sixteen_textures() -> None:
    """Sixteen textures fill a 4x4 grid and the last one maps to cell 15."""
    textures = {fdid: Image.new("RGBA", (2, 2), (fdid, 0, 0, 255)) for fdid in range(1, 17)}
    tri_fdids = np.array(list(range(1, 17)), dtype=np.uint32)
    tri_uvs = np.zeros((16, 3, 2), dtype=np.float32)
    atlas, uvs, grid, tri_cells = _combine_textures(tri_uvs, tri_fdids, textures)
    assert atlas.size == (8, 8)
    assert grid == 4
    assert np.allclose(uvs, tri_uvs)
    assert tri_cells.tolist() == list(range(16))


def test_combine_textures_rejects_seventeen_textures() -> None:
    """More than sixteen textures is a clear error instead of a silent crop."""
    textures = {fdid: Image.new("RGBA", (2, 2)) for fdid in range(1, 18)}
    tri_fdids = np.array(list(range(1, 18)), dtype=np.uint32)
    tri_uvs = np.zeros((17, 3, 2), dtype=np.float32)
    with pytest.raises(RuntimeError, match="up to 16"):
        _combine_textures(tri_uvs, tri_fdids, textures)


def test_vertex_ao_darkens_a_concave_crease() -> None:
    """A floor/wall crease occludes the shared vertices while the open plane stays fully visible."""
    pytest.importorskip("trimesh")
    pytest.importorskip("embreex")
    floor = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 0, 0), (1, 1, 0), (0, 1, 0)]
    wall = [(0, 0, 0), (0, 0, 1), (0, 1, 1), (0, 0, 0), (0, 1, 1), (0, 1, 0)]
    positions = np.array(floor + wall, dtype=np.float32)
    normals = np.array([[0, 0, 1], [0, 0, 1], [1, 0, 0], [1, 0, 0]], dtype=np.float32)
    ao = _vertex_ao(positions, normals)
    assert float(ao.min()) < 0.95
    assert float(ao.max()) == pytest.approx(1.0)


def test_alpha_weighted_mips_preserves_colored_mip_levels() -> None:
    """Alpha-weighted mipmaps must keep colored foliage tones instead of clipping to white."""
    from wowmap_import.impostor import alpha_weighted_mips

    albedo = np.zeros((16, 16, 4), dtype=np.uint8)
    albedo[..., 0] = 40
    albedo[..., 1] = 110
    albedo[..., 2] = 35
    albedo[..., 3] = 255
    surface = np.zeros((16, 16, 4), dtype=np.uint8)
    surface[..., 2] = 255
    surface[..., 3] = 255

    albedo_mips, _ = alpha_weighted_mips(albedo, surface)
    assert len(albedo_mips) > 1
    for mip in albedo_mips[1:]:
        mean_rgb = mip[..., :3].mean(axis=(0, 1))
        assert np.all(np.abs(mean_rgb - np.array([40.0, 110.0, 35.0])) <= 10.0)
