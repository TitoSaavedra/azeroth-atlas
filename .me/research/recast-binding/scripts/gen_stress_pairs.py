#!/usr/bin/env python3
"""Generates the seeded point pairs both legs use to time queries on the large stress navmesh.

The pairs lie on the walkable terrain triangles of world 3 (the ``terrain`` group, area id other than 0):
each point is a uniformly random barycentric point of a randomly chosen terrain triangle. The output is
``scene/world3.stress-pairs.json``: 1,000 pairs of ``[x1, y1, z1, x2, y2, z2]`` in frame F, rounded to
six decimals so both legs parse identical numbers.

Usage:
    python -I gen_stress_pairs.py
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
SCENE = HERE.parent / "scene"
OUTPUT = SCENE / "world3.stress-pairs.json"
SEED = 20260610
PAIR_COUNT = 1000


def main() -> None:
    """Reads world 3, samples the pairs and writes the JSON file."""
    scene = json.loads((SCENE / "scene.json").read_text(encoding="utf-8"))
    world = next(w for w in scene["worlds"] if w["id"] == 3)
    terrain = next(g for g in world["groups"] if g["name"] == "terrain")
    first, count = terrain["firstTriangle"], terrain["triangleCount"]
    vertices = np.fromfile(SCENE / world["files"]["vertices"]["file"], dtype="<f4").reshape(-1, 3)
    triangles = np.fromfile(SCENE / world["files"]["triangles"]["file"], dtype="<u4").reshape(-1, 3)
    areas = np.fromfile(SCENE / world["files"]["areas"]["file"], dtype="u1")
    candidates = [i for i in range(first, first + count) if areas[i] != 0]
    rng = np.random.default_rng(SEED)
    pairs = []
    for _ in range(PAIR_COUNT):
        row = []
        for _ in range(2):
            index = candidates[int(rng.integers(0, len(candidates)))]
            corner = vertices[triangles[index]].astype(np.float64)
            weights = rng.random(2)
            if weights.sum() > 1.0:
                weights = 1.0 - weights
            point = corner[0] + weights[0] * (corner[1] - corner[0]) + weights[1] * (corner[2] - corner[0])
            row.extend(round(float(v), 6) for v in point)
        pairs.append(row)
    document = {
        "seed": SEED,
        "world": 3,
        "frame": "F",
        "source": f"uniform random points on the {len(candidates)} walkable terrain triangles of world 3",
        "pairs": pairs,
    }
    OUTPUT.write_text(json.dumps(document) + "\n", encoding="utf-8")
    print(f"wrote {OUTPUT.name}: {len(pairs)} pairs from {len(candidates)} triangles")


if __name__ == "__main__":
    main()
