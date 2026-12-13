"""Parity of `baked_structure_height` with the TypeScript `bakedStructureHeight` on shared synthetic vectors."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from wowmap_import.buildings import _is_mega_wmo, baked_structure_height
from wowread.wmo import MODF_FLAG_USE_FILEDATAID, ModfEntry

VECTOR_PATH = (
    Path(__file__).resolve().parents[2] / "packages" / "engine" / "src" / "tiles" / "__fixtures__" / "display-height-v1.json"
)
VECTORS = json.loads(VECTOR_PATH.read_text(encoding="utf-8"))
TOLERANCE_YARDS = 1e-5


def test_vector_file_is_version_1_with_enough_cases() -> None:
    """The shared vector file has the schema version and at least ten cases."""
    assert VECTORS["version"] == 1
    assert len(VECTORS["cases"]) >= 10


@pytest.mark.parametrize("case", VECTORS["cases"], ids=[c["name"] for c in VECTORS["cases"]])
def test_baked_structure_height_matches_vector(case: dict) -> None:
    """Each shared case gives the hand-computed height within 1e-5 yd."""
    baseline = float(case["baseline"])
    extent = case["extentYd"]
    bounds_max = case["boundsMaxZ"]
    is_mega = False
    if case["kind"] != "m2":
        entry = ModfEntry(
            file_data_id=1,
            name_path=None,
            unique_id=1,
            position=(0.0, 0.0, 0.0),
            rotation_deg=(0.0, 0.0, 0.0),
            bounds_min=(0.0, 0.0, 0.0),
            bounds_max=(float(extent), 1.0, float(extent)),
            scale=1.0,
            flags=MODF_FLAG_USE_FILEDATAID,
            doodad_set=0,
            name_set=0,
        )
        is_mega = _is_mega_wmo(entry)
    z_rel = np.array([case["z"] - baseline], dtype=np.float32)
    pos_z = case["positionZ"] - baseline
    bounds_max_rel = None if bounds_max is None else bounds_max - baseline
    result = baked_structure_height(z_rel, pos_z, bounds_max_rel, is_mega)
    assert result.dtype == np.float32
    assert abs(float(result[0]) - case["expectedB"]) < TOLERANCE_YARDS
