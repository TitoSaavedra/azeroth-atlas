"""BLTE container decoding.

Layout (big-endian integers):
- `BLTE` magic, then uint32 `headerSize`. When `headerSize` is 0 the stream is one block that runs to the end.
- Otherwise the chunk table follows: uint8 table format (0x0F), uint24 block count, and per block
  `rawSize` (uint32, includes the mode byte), `logicalSize` (uint32) and a 16-byte checksum.
  `headerSize` equals 8 + 4 + 24 * blockCount, and the blocks start right after the header.
- Each block starts with a mode byte: `N` plain, `Z` zlib, `E` encrypted, `F` recursive, `4` LZ4.

Only N and Z are decoded here. E raises `EncryptedBlockError`, the others raise `UnsupportedBlockError`.
"""

from __future__ import annotations

import zlib
from collections.abc import Iterator

from .errors import EncryptedBlockError, FormatError, UnsupportedBlockError

BLTE_MAGIC = b"BLTE"
_TABLE_FORMAT = 0x0F
_BLOCK_ENTRY_SIZE = 24
_FIXED_HEADER = 8  # magic + headerSize
_CHUNK_TABLE_PREFIX = 4  # tableFormat (1 byte) + blockCount (3 bytes)


def iter_blte_blocks(data: bytes | memoryview) -> Iterator[bytes]:
    """Yield the decoded payload of every block, in order, without joining them.

    Callers that handle large files can write each block out as it arrives.
    """
    view = memoryview(data)
    if len(view) < _FIXED_HEADER or bytes(view[:4]) != BLTE_MAGIC:
        raise FormatError("stream does not start with the BLTE magic")

    header_size = int.from_bytes(view[4:8], "big")
    if header_size == 0:
        yield _decode_block(view[_FIXED_HEADER:], index=0)
        return

    if header_size < _FIXED_HEADER + _CHUNK_TABLE_PREFIX or header_size > len(view):
        raise FormatError(f"BLTE header size {header_size} is out of range")
    if view[8] != _TABLE_FORMAT:
        raise FormatError(f"unsupported BLTE table format 0x{view[8]:02x}")

    block_count = int.from_bytes(view[9:12], "big")
    if block_count == 0 or _FIXED_HEADER + _CHUNK_TABLE_PREFIX + _BLOCK_ENTRY_SIZE * block_count != header_size:
        raise FormatError("BLTE chunk table does not match the header size")

    position = header_size
    table_start = _FIXED_HEADER + _CHUNK_TABLE_PREFIX
    for index in range(block_count):
        entry = table_start + index * _BLOCK_ENTRY_SIZE
        raw_size = int.from_bytes(view[entry : entry + 4], "big")
        logical_size = int.from_bytes(view[entry + 4 : entry + 8], "big")
        end = position + raw_size
        if raw_size < 1 or end > len(view):
            raise FormatError(f"BLTE block {index} runs past the end of the stream")
        block = _decode_block(view[position:end], index=index)
        if len(block) != logical_size:
            raise FormatError(f"BLTE block {index} decoded to {len(block)} bytes, expected {logical_size}")
        yield block
        position = end


def decode_blte(data: bytes | memoryview) -> bytes:
    """Decode a whole BLTE stream into one bytes object."""
    return b"".join(iter_blte_blocks(data))


def _decode_block(block: memoryview, *, index: int) -> bytes:
    if len(block) < 1:
        raise FormatError(f"BLTE block {index} is empty")
    mode = chr(block[0])
    payload = block[1:]
    if mode == "N":
        return bytes(payload)
    if mode == "Z":
        try:
            return zlib.decompress(payload)
        except zlib.error as exc:
            raise FormatError(f"BLTE block {index} has invalid zlib data: {exc}") from exc
    if mode == "E":
        raise EncryptedBlockError(f"BLTE block {index} is encrypted (mode E)")
    if mode in ("4", "F"):
        raise UnsupportedBlockError(f"BLTE block {index} uses unsupported mode {mode!r}")
    raise FormatError(f"BLTE block {index} has unknown mode byte 0x{block[0]:02x}")
