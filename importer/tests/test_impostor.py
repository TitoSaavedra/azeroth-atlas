"""Unit tests for the pure impostor math and mip generation."""

from __future__ import annotations

import numpy as np
import pytest

from wowmap_import.impostor import alpha_weighted_mips, card_basis, hemi_decode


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
