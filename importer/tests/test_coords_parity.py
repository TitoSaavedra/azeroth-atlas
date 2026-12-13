"""Parity of `wow_to_world_yards` with the TypeScript `clientToEnginePlane` on shared synthetic vectors."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from wowmap_import.coords import wow_to_world_yards
from wowmap_import.world import Footprint, Placement

VECTOR_PATH = (
    Path(__file__).resolve().parents[2] / "packages" / "engine" / "src" / "tiles" / "__fixtures__" / "client-frame-v1.json"
)
VECTORS = json.loads(VECTOR_PATH.read_text(encoding="utf-8"))
TOLERANCE_YARDS = 1e-6
LAYOUT = [
    Placement(
        map_id=f["mapId"],
        world_x=f["worldX"],
        world_y=f["worldY"],
        footprint=Footprint(
            min_x=f["footprint"]["minX"],
            max_x=f["footprint"]["maxX"],
            min_y=f["footprint"]["minY"],
            max_y=f["footprint"]["maxY"],
        ),
    )
    for f in VECTORS["frames"]
]


def test_vector_file_is_version_1() -> None:
    """The shared vector file has the expected schema version."""
    assert VECTORS["version"] == 1


@pytest.mark.parametrize("vector", VECTORS["toEngine"], ids=lambda v: f"{v['mapId']}-{v['x']}-{v['y']}")
def test_to_engine_xy_matches_vector(vector: dict) -> None:
    """The F to engine plane XY of each shared vector matches within 1e-6 yd."""
    engine_x, engine_y = wow_to_world_yards(vector["mapId"], vector["x"], vector["y"], layout=LAYOUT)
    assert abs(engine_x - vector["engineX"]) < TOLERANCE_YARDS
    assert abs(engine_y - vector["engineY"]) < TOLERANCE_YARDS
