"""Unit tests for the world-scale LOD 0 foliage canopy generator."""

from __future__ import annotations

import json
from pathlib import Path
import struct

from wowmap_import.foliage_lod0 import build_foliage_lod0


def test_build_foliage_lod0_subsamples_and_writes_bin(tmp_path: Path) -> None:
    """LOD 0 generator subsamples WTI1 instances and writes FLT0 lod0.bin."""
    header = struct.pack("<4sIII", b"WTI1", 1, 6, 0)
    instances = b"".join(struct.pack("<fffHHff", float(i), float(i), 10.0, 1, 0, 1.2, 0.0) for i in range(6))
    (tmp_path / "0_0.wti").write_bytes(header + instances)
    (tmp_path / "index.json").write_text(
        json.dumps({"version": 1, "tiles": [{"file": "0_0.wti"}]}),
        encoding="utf-8",
    )

    meta = build_foliage_lod0(tmp_path, max_trees=4)
    assert meta is not None
    assert meta["count"] == 4
    data = (tmp_path / "lod0.bin").read_bytes()
    magic, count = struct.unpack_from("<4sI", data, 0)
    assert magic == b"FLT0"
    assert count == 4
    assert len(data) == 8 + 4 * 16
