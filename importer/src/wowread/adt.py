"""ADT root file: the liquid (MH2O) chunk, as a per-cell liquid map of one 64 x 64 ADT.

An ADT is split into 16 x 16 map chunks (MCNK), and each chunk into 8 x 8 liquid tiles, so one ADT has 128 x 128 liquid
cells. The MH2O chunk (wowdev.wiki, ADT/v18) holds, for each of the 256 chunks, a header with the offset of its liquid
instances. Each instance names a liquid type id, a rectangle of tiles and an optional bitmap of the tiles that really
hold liquid.

Verified on the Forever client (build 1.60.1.71139) on 2026-11-29: the offsets count from the first byte after the
chunk header (the payload), the 256 chunk headers take 12 bytes each, an instance takes 24 bytes, and the liquid type is
a uint16 (ids seen up to 1250), so every cell stores a full uint16. Exists bitmaps are one uint64 per chunk: bit
(row * 8 + column) is set when that tile holds liquid.

This module only parses bytes. It does not decide what a liquid type means: that is the importer's business.
"""

from __future__ import annotations

from array import array
from struct import Struct

from .errors import FormatError
from .wdt import iter_chunks

CHUNKS_PER_SIDE = 16  # map chunks (MCNK) in one ADT, per side
TILES_PER_CHUNK_SIDE = 8  # liquid tiles in one map chunk, per side
CELLS_PER_SIDE = CHUNKS_PER_SIDE * TILES_PER_CHUNK_SIDE  # 128 liquid cells per ADT side
NO_LIQUID = 0xFFFF  # cell value when the cell holds no liquid; any other value is a liquid type id

_CHUNK_HEADER = Struct("<3I")  # offset_instances, layer_count, offset_attributes
_INSTANCE = Struct("<HHffBBBBII")  # liquid_type, vertex_format, min/max height, x, y, width, height, exists, vertices
_EXISTS_BITMAP = Struct("<Q")


def parse_liquid_cells(mh2o_payload: bytes | memoryview) -> array:
    """Parse the MH2O chunk payload into the 128 x 128 liquid cells of one ADT.

    Each cell is `NO_LIQUID` or the liquid type id of the instance covering it. Where two layers overlap, the later
    instance wins.

    Args:
        mh2o_payload: The payload of the MH2O chunk, the bytes after its 8-byte header.

    Returns:
        An unsigned 16-bit array of 128 * 128 values, row-major (index = y * 128 + x).

    Raises:
        FormatError: If the chunk headers are truncated, an instance or bitmap runs past the payload, a rectangle leaves
            its 8 x 8 chunk, or a liquid type equals `NO_LIQUID`.
    """
    payload = memoryview(mh2o_payload)
    cells = array("H", [NO_LIQUID]) * (CELLS_PER_SIDE * CELLS_PER_SIDE)
    headers_size = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE * _CHUNK_HEADER.size
    if len(payload) < headers_size:
        raise FormatError(f"MH2O payload is {len(payload)} bytes, the 256 chunk headers need {headers_size}")

    for chunk_index in range(CHUNKS_PER_SIDE * CHUNKS_PER_SIDE):
        offset_instances, layer_count, _ = _CHUNK_HEADER.unpack_from(payload, chunk_index * _CHUNK_HEADER.size)
        chunk_x = chunk_index % CHUNKS_PER_SIDE
        chunk_y = chunk_index // CHUNKS_PER_SIDE
        for layer in range(layer_count):
            instance_at = offset_instances + layer * _INSTANCE.size
            if instance_at + _INSTANCE.size > len(payload):
                raise FormatError(f"MH2O instance of chunk {chunk_index} runs past the payload")
            (liquid_type, _format, _min_h, _max_h, x_off, y_off, width, height, exists_at, _vertices) = (
                _INSTANCE.unpack_from(payload, instance_at)
            )
            if x_off + width > TILES_PER_CHUNK_SIDE or y_off + height > TILES_PER_CHUNK_SIDE:
                raise FormatError(f"MH2O instance of chunk {chunk_index} leaves its 8 x 8 tiles")
            exists = _exists_mask(payload, exists_at)
            value = _liquid_value(liquid_type)
            for tile_y in range(y_off, y_off + height):
                for tile_x in range(x_off, x_off + width):
                    if exists is not None and not (exists >> (tile_y * TILES_PER_CHUNK_SIDE + tile_x)) & 1:
                        continue
                    x = chunk_x * TILES_PER_CHUNK_SIDE + tile_x
                    y = chunk_y * TILES_PER_CHUNK_SIDE + tile_y
                    cells[y * CELLS_PER_SIDE + x] = value
    return cells


def read_liquid_cells(root_adt: bytes | memoryview) -> array | None:
    """Return the liquid cells of an ADT root file.

    Args:
        root_adt: The bytes of the ADT root file.

    Returns:
        The 128 x 128 liquid cells as in `parse_liquid_cells`, or None when the file has no MH2O chunk (no liquid at
        all).

    Raises:
        FormatError: If the top-level chunks are truncated or the MH2O payload is malformed.
    """
    for chunk_id, payload in iter_chunks(root_adt):
        if chunk_id == "MH2O":
            return parse_liquid_cells(payload)
    return None


def _exists_mask(payload: memoryview, exists_at: int) -> int | None:
    """Read the exists bitmap of one liquid instance.

    Args:
        payload: The MH2O payload.
        exists_at: Offset of the bitmap in the payload, or 0 when the instance has no bitmap.

    Returns:
        The 64-bit bitmap, or None when the instance has no bitmap (every tile of its rectangle holds liquid).

    Raises:
        FormatError: If the bitmap runs past the end of the payload.
    """
    if exists_at == 0:
        return None
    if exists_at + _EXISTS_BITMAP.size > len(payload):
        raise FormatError("MH2O exists bitmap runs past the payload")
    (mask,) = _EXISTS_BITMAP.unpack_from(payload, exists_at)
    return mask


def _liquid_value(liquid_type: int) -> int:
    """Check that a liquid type id can be stored in a cell and return it.

    Args:
        liquid_type: The liquid type id of an instance (uint16).

    Returns:
        The id, unchanged.

    Raises:
        FormatError: If the id equals `NO_LIQUID`, which is reserved for empty cells.
    """
    if liquid_type == NO_LIQUID:
        raise FormatError(f"liquid type {liquid_type} is reserved for empty cells")
    return liquid_type
