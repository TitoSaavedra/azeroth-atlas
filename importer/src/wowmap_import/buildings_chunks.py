"""4x4 ADT super-tile packer for WMB2 building meshes."""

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


def _read_wmb_batches(wmb_path: Path) -> list[tuple[int, bytes]]:
    """Read ``(texture_fdid, vertex_payload)`` pairs from a ``WMB2`` file.

    Args:
        wmb_path: Path to a ``WMB2`` file.

    Returns:
        List of ``(texture_fdid, raw_vertex_bytes)`` tuples.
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

    out: list[tuple[int, bytes]] = []
    for i in range(batch_count):
        fdid, first_vertex, v_count = struct.unpack_from(_BATCH_FMT, data, batches_offset + i * _BATCH_SIZE)
        if v_count == 0:
            continue
        start = payload_offset + first_vertex * _VERTEX_STRIDE
        end = start + v_count * _VERTEX_STRIDE
        out.append((fdid, data[start:end]))
    return out


def pack_wmb_4x4_chunks(
    tiles_dir: Path,
    *,
    chunk_size: int = 4,
) -> list[dict[str, object]]:
    """Merge per-ADT ``WMB2`` tiles into ``4x4`` super-tile chunk files.

    Groups tiles in ``tiles_dir / "index.json"`` by ``(wx // chunk_size, wy // chunk_size)``
    and merges batches sharing the same ``texture_fdid`` into ``chunk_{cx}_{cy}.wmb``.

    Args:
        tiles_dir: Directory containing ``index.json`` and ``.wmb`` tiles.
        chunk_size: Number of ADTs per chunk side (default ``4``).

    Returns:
        List of chunk metadata entries written into ``index.json["chunks"]``.
    """
    index_path = tiles_dir / "index.json"
    if not index_path.is_file():
        return []

    raw_index = json.loads(index_path.read_text(encoding="utf-8"))
    tiles = raw_index.get("tiles", [])
    groups: dict[tuple[int, int], list[dict[str, object]]] = {}
    for entry in tiles:
        wx = entry.get("wx")
        wy = entry.get("wy")
        if not isinstance(wx, int) or not isinstance(wy, int):
            continue
        key = (wx // chunk_size, wy // chunk_size)
        groups.setdefault(key, []).append(entry)

    chunk_entries: list[dict[str, object]] = []
    for (cx, cy), entries in sorted(groups.items()):
        by_fdid: dict[int, list[bytes]] = {}
        wx_vals: list[int] = []
        wy_vals: list[int] = []
        for entry in entries:
            file_name = entry.get("file")
            if not isinstance(file_name, str) or not file_name:
                continue
            tile_path = tiles_dir / file_name
            if not tile_path.is_file():
                continue
            wx_vals.append(int(entry["wx"]))  # type: ignore[arg-type]
            wy_vals.append(int(entry["wy"]))  # type: ignore[arg-type]
            for fdid, payload in _read_wmb_batches(tile_path):
                by_fdid.setdefault(fdid, []).append(payload)

        if not by_fdid:
            continue

        batches_meta: list[tuple[int, int, int]] = []
        payload_parts: list[bytes] = []
        cursor = 0
        for fdid, parts in sorted(by_fdid.items()):
            merged = b"".join(parts)
            v_count = len(merged) // _VERTEX_STRIDE
            batches_meta.append((fdid, cursor, v_count))
            payload_parts.append(merged)
            cursor += v_count

        header = struct.pack(_HEADER_FMT, _WMB_MAGIC, _WMB_VERSION, cursor, len(batches_meta))
        batch_table = b"".join(struct.pack(_BATCH_FMT, f, fv, vc) for f, fv, vc in batches_meta)
        out_bytes = header + batch_table + b"".join(payload_parts)

        chunk_file = f"chunk_{cx}_{cy}.wmb"
        (tiles_dir / chunk_file).write_bytes(out_bytes)
        chunk_entries.append(
            {
                "cx": cx,
                "cy": cy,
                "wxMin": min(wx_vals),
                "wyMin": min(wy_vals),
                "wxMax": max(wx_vals),
                "wyMax": max(wy_vals),
                "file": chunk_file,
                "triangles": cursor // 3,
                "bytes": len(out_bytes),
            }
        )

    raw_index["chunks"] = chunk_entries
    index_path.write_text(json.dumps(raw_index, separators=(",", ":")), encoding="utf-8")
    return chunk_entries
