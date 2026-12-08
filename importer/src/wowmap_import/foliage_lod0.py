"""World-scale ultra-lightweight LOD 0 foliage canopy generator."""

from __future__ import annotations

import json
from pathlib import Path
import struct

_WTI_MAGIC = b"WTI1"
_WTI_HEADER_FMT = "<4sIII"
_WTI_HEADER_SIZE = struct.calcsize(_WTI_HEADER_FMT)
_WTI_STRIDE = 24
_LOD0_MAGIC = b"FLT0"


def build_foliage_lod0(
    foliage_dir: Path,
    *,
    max_trees: int = 40_000,
) -> dict[str, object] | None:
    """Build a compact ``lod0.bin`` tree canopy buffer from existing ``WTI1`` tiles.

    Args:
        foliage_dir: Directory containing ``index.json`` and ``.wti`` tiles.
        max_trees: Maximum number of tree instances kept in ``lod0.bin``.

    Returns:
        Metadata dict written to ``index.json["lod0"]``, or ``None`` if no trees exist.
    """
    index_path = foliage_dir / "index.json"
    if not index_path.is_file():
        return None

    raw_index = json.loads(index_path.read_text(encoding="utf-8"))
    tiles = raw_index.get("tiles", [])
    samples: list[bytes] = []

    for entry in tiles:
        file_name = entry.get("file")
        if not isinstance(file_name, str) or not file_name:
            continue
        wti_path = foliage_dir / file_name
        if not wti_path.is_file():
            continue
        data = wti_path.read_bytes()
        if len(data) < _WTI_HEADER_SIZE:
            continue
        magic, version, count, _ = struct.unpack_from(_WTI_HEADER_FMT, data, 0)
        if magic != _WTI_MAGIC or version != 1 or count == 0:
            continue
        if len(data) < _WTI_HEADER_SIZE + count * _WTI_STRIDE:
            continue
        for i in range(count):
            off = _WTI_HEADER_SIZE + i * _WTI_STRIDE
            wx, wy, wz, _, _, scale, _ = struct.unpack_from("<fffHHff", data, off)
            samples.append(struct.pack("<ffff", wx, wy, wz, scale))

    if not samples:
        return None

    if len(samples) > max_trees:
        step = len(samples) / max_trees
        samples = [samples[int(i * step)] for i in range(max_trees)]

    header = struct.pack("<4sI", _LOD0_MAGIC, len(samples))
    out_bytes = header + b"".join(samples)
    out_path = foliage_dir / "lod0.bin"
    out_path.write_bytes(out_bytes)

    meta: dict[str, object] = {"file": "lod0.bin", "count": len(samples), "bytes": len(out_bytes)}
    raw_index["lod0"] = meta
    index_path.write_text(json.dumps(raw_index, separators=(",", ":")), encoding="utf-8")
    return meta
