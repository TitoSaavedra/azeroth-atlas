"""Continent-scale ultra low-poly LOD 0 building silhouette generator."""

from __future__ import annotations

import json
from pathlib import Path
import struct

_WMB_MAGIC = b"WMB2"
_WMB_VERSION = 2
_HEADER_FMT = "<4sIII"
_HEADER_SIZE = struct.calcsize(_HEADER_FMT)
_BATCH_FMT = "<III"
_BATCH_SIZE = struct.calcsize(_BATCH_FMT)
_VERTEX_STRIDE = 28
_FOLIAGE_FLAG = 0x80000000


def _extract_non_foliage_triangles(wmb_path: Path) -> list[bytes]:
    """Read a ``WMB2`` file and return raw 3-vertex triangle chunks excluding foliage batches.

    Args:
        wmb_path: Path to an existing ``WMB2`` `.wmb` tile.

    Returns:
        List of 84-byte triangle payloads (3 vertices * 28 bytes).
    """
    data = wmb_path.read_bytes()
    if len(data) < _HEADER_SIZE:
        return []
    magic, version, vertex_count, batch_count = struct.unpack_from(_HEADER_FMT, data, 0)
    if magic != _WMB_MAGIC or version != _WMB_VERSION or vertex_count == 0 or batch_count == 0:
        return []

    batches_offset = _HEADER_SIZE
    payload_offset = batches_offset + batch_count * _BATCH_SIZE
    if len(data) < payload_offset + vertex_count * _VERTEX_STRIDE:
        return []

    triangles: list[bytes] = []
    tri_stride = _VERTEX_STRIDE * 3
    for i in range(batch_count):
        fdid, first_vertex, v_count = struct.unpack_from(_BATCH_FMT, data, batches_offset + i * _BATCH_SIZE)
        if fdid & _FOLIAGE_FLAG:
            continue
        tri_count = v_count // 3
        start = payload_offset + first_vertex * _VERTEX_STRIDE
        for t in range(tri_count):
            off = start + t * tri_stride
            triangles.append(data[off : off + tri_stride])
    return triangles


def build_lod0_from_wmb_tiles(
    tiles_dir: Path,
    *,
    max_triangles_per_file: int = 25_000,
) -> list[dict[str, object]]:
    """Build a compact ``world_lod0.wmb`` silhouette mesh from existing ``WMB2`` tiles.

    Reads ``tiles_dir / "index.json"``, collects non-foliage triangles across all listed
    tiles, uniformly subsamples them to ``max_triangles_per_file`` (< 2.2 MB), writes
    ``world_lod0.wmb``, and updates ``index.json["lod0"]``.

    Args:
        tiles_dir: Directory containing ``index.json`` and ``.wmb`` tiles (e.g. ``tiles/3d``).
        max_triangles_per_file: Maximum triangles kept in ``world_lod0.wmb``.

    Returns:
        List of ``lod0`` index entries written into ``index.json``.
    """
    index_path = tiles_dir / "index.json"
    if not index_path.is_file():
        return []

    raw_index = json.loads(index_path.read_text(encoding="utf-8"))
    tiles = raw_index.get("tiles", [])
    all_triangles: list[bytes] = []
    for entry in tiles:
        file_name = entry.get("file")
        if not isinstance(file_name, str) or not file_name:
            continue
        tile_path = tiles_dir / file_name
        if tile_path.is_file():
            all_triangles.extend(_extract_non_foliage_triangles(tile_path))

    if not all_triangles:
        raw_index["lod0"] = []
        index_path.write_text(json.dumps(raw_index, separators=(",", ":")), encoding="utf-8")
        return []

    if len(all_triangles) > max_triangles_per_file:
        step = len(all_triangles) / max_triangles_per_file
        sampled = [all_triangles[int(i * step)] for i in range(max_triangles_per_file)]
    else:
        sampled = all_triangles

    vertex_count = len(sampled) * 3
    header = struct.pack(_HEADER_FMT, _WMB_MAGIC, _WMB_VERSION, vertex_count, 1)
    batch = struct.pack(_BATCH_FMT, 0, 0, vertex_count)
    out_bytes = header + batch + b"".join(sampled)

    out_name = "world_lod0.wmb"
    (tiles_dir / out_name).write_bytes(out_bytes)

    lod0_entries: list[dict[str, object]] = [
        {"mapId": 0, "file": out_name, "bytes": len(out_bytes)},
    ]
    raw_index["lod0"] = lod0_entries
    index_path.write_text(json.dumps(raw_index, separators=(",", ":")), encoding="utf-8")
    return lod0_entries
