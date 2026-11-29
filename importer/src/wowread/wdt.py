"""WDT map descriptor: chunked file whose `MAID` chunk lists, for each 64x64 ADT slot, the FileDataIDs of its files.

Chunk IDs are stored reversed on disk (`MAID` is written as `DIAM`); each chunk is a 4-byte ID and a uint32 LE size.
`MAID` (8.1.0 and later) holds 64 * 64 records of eight uint32 FileDataIDs in this order:
root ADT, obj0, obj1, tex0, lod, map texture, map texture N, minimap texture.
"""

from __future__ import annotations

from dataclasses import dataclass
from struct import Struct

from .errors import FormatError

GRID_SIZE = 64
_RECORD = Struct("<8I")
_CHUNK_HEADER = Struct("<4sI")


@dataclass(frozen=True, slots=True)
class MapFileDataIDs:
    root_adt: int
    obj0_adt: int
    obj1_adt: int
    tex0_adt: int
    lod_adt: int
    map_texture: int
    map_texture_n: int
    minimap_texture: int


def iter_chunks(data: bytes | memoryview):
    """Yield (chunk id, payload) pairs. IDs are returned un-reversed, e.g. `MAID`."""
    view = memoryview(data)
    position = 0
    while position < len(view):
        if position + _CHUNK_HEADER.size > len(view):
            raise FormatError("WDT chunk header is truncated")
        raw_id, size = _CHUNK_HEADER.unpack_from(view, position)
        start = position + _CHUNK_HEADER.size
        end = start + size
        if end > len(view):
            raise FormatError("WDT chunk runs past the end of the file")
        yield raw_id[::-1].decode("ascii", errors="replace"), view[start:end]
        position = end


def parse_maid(data: bytes | memoryview) -> list[MapFileDataIDs | None]:
    """Return the 4096 MAID records in file order (index = row * 64 + column as stored; see `maid_index`).

    Empty slots are returned as None when every ID is zero.
    """
    payload = next((chunk for chunk_id, chunk in iter_chunks(data) if chunk_id == "MAID"), None)
    if payload is None:
        raise FormatError("WDT file has no MAID chunk")
    expected = GRID_SIZE * GRID_SIZE * _RECORD.size
    if len(payload) < expected:
        raise FormatError(f"MAID chunk is {len(payload)} bytes, expected at least {expected}")

    records: list[MapFileDataIDs | None] = []
    for index in range(GRID_SIZE * GRID_SIZE):
        values = _RECORD.unpack_from(payload, index * _RECORD.size)
        records.append(None if not any(values) else MapFileDataIDs(*values))
    return records


def maid_index(x: int, y: int) -> int:
    """Position of ADT column `x` and row `y` in the MAID record list.

    Verified on map 0 (azeroth) against the listfile names `azeroth_<X>_<Y>.adt` on 2026-11-29: the record at index
    Y * 64 + X holds ADT X,Y, for all 736 populated records. X is the first number in the ADT name, Y the second.
    """
    if not (0 <= x < GRID_SIZE and 0 <= y < GRID_SIZE):
        raise ValueError(f"ADT coordinates out of range: {x}, {y}")
    return y * GRID_SIZE + x
