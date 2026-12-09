"""Unit tests for the 4x4 WMB2 super-tile chunk packer."""

from __future__ import annotations

import json
from pathlib import Path
import struct

from wowmap_import.buildings_chunks import pack_wmb_4x4_chunks


def _make_wmb(fdid: int, triangles: int) -> bytes:
    """Build a minimal valid WMB2 buffer."""
    v_count = triangles * 3
    header = struct.pack("<4sIII", b"WMB2", 2, v_count, 1)
    batch = struct.pack("<III", fdid, 0, v_count)
    return header + batch + (b"\x02" * (v_count * 28))


def test_pack_wmb_4x4_chunks_merges_by_texture_fdid(tmp_path: Path) -> None:
    """Adjacent tiles in the same 4x4 cell merge into one chunk_{cx}_{cy}.wmb."""
    (tmp_path / "0_0.wmb").write_bytes(_make_wmb(100, 4))
    (tmp_path / "1_1.wmb").write_bytes(_make_wmb(100, 6))
    (tmp_path / "4_0.wmb").write_bytes(_make_wmb(200, 2))
    (tmp_path / "index.json").write_text(
        json.dumps(
            {
                "version": 2,
                "tiles": [
                    {"wx": 0, "wy": 0, "file": "0_0.wmb", "triangles": 4, "bytes": 100},
                    {"wx": 1, "wy": 1, "file": "1_1.wmb", "triangles": 6, "bytes": 100},
                    {"wx": 4, "wy": 0, "file": "4_0.wmb", "triangles": 2, "bytes": 100},
                ],
            }
        ),
        encoding="utf-8",
    )

    chunks = pack_wmb_4x4_chunks(tmp_path, chunk_size=4)
    assert len(chunks) == 2
    assert chunks[0]["file"] == "chunk_0_0.wmb"
    assert chunks[0]["triangles"] == 10
    assert chunks[1]["file"] == "chunk_1_0.wmb"
    assert chunks[1]["triangles"] == 2
