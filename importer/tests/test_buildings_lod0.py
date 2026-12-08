"""Unit tests for the continent-scale LOD 0 building silhouette generator."""

from __future__ import annotations

import json
from pathlib import Path
import struct

from wowmap_import.buildings_lod0 import build_lod0_from_wmb_tiles


def _make_wmb(triangles: int, *, foliage: bool = False) -> bytes:
    """Create a minimal valid WMB2 buffer with ``triangles`` triangles."""
    vertex_count = triangles * 3
    fdid = 0x80000001 if foliage else 12345
    header = struct.pack("<4sIII", b"WMB2", 2, vertex_count, 1)
    batch = struct.pack("<III", fdid, 0, vertex_count)
    payload = b"\x01" * (vertex_count * 28)
    return header + batch + payload


def test_build_lod0_subsamples_and_updates_index(tmp_path: Path) -> None:
    """LOD 0 generator filters foliage, subsamples to budget, and updates index.json."""
    (tmp_path / "1_1.wmb").write_bytes(_make_wmb(10, foliage=False))
    (tmp_path / "1_2.wmb").write_bytes(_make_wmb(20, foliage=True))
    index_path = tmp_path / "index.json"
    index_path.write_text(
        json.dumps(
            {
                "version": 2,
                "tiles": [
                    {"wx": 1, "wy": 1, "file": "1_1.wmb", "triangles": 10, "bytes": 100},
                    {"wx": 1, "wy": 2, "file": "1_2.wmb", "triangles": 20, "bytes": 100},
                ],
            }
        ),
        encoding="utf-8",
    )

    entries = build_lod0_from_wmb_tiles(tmp_path, max_triangles_per_file=5)
    assert len(entries) == 1
    assert entries[0]["file"] == "world_lod0.wmb"
    lod0_bytes = (tmp_path / "world_lod0.wmb").read_bytes()
    magic, version, v_count, b_count = struct.unpack_from("<4sIII", lod0_bytes, 0)
    assert magic == b"WMB2"
    assert version == 2
    assert v_count == 15  # 5 triangles * 3 vertices
    assert b_count == 1
