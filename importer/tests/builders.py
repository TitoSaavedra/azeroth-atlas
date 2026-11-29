"""Builders for synthetic CASC bytes.

Every file the tests read is assembled here, in code, from the documented layouts (plus the client quirks recorded in
`.me/research/`). No file from the game client is used, so the tests run offline and can be committed.
"""

from __future__ import annotations

import hashlib
import struct
import zlib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

LOCALE_ENUS = 0x0000_0002
LOCALE_ESMX = 0x0000_1000
LOCALE_ALL_CLIENT = 0x0001_73F6  # "all locales" mask in this client build
NO_NAME_HASH_FLAG = 0x1000_0000
MAID_RECORDS = 64 * 64


# --- BLTE -------------------------------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class BlteBlock:
    """One block of a BLTE stream: its encoded bytes (mode byte first) and the size it must decode to."""

    encoded: bytes
    logical_size: int


def n_block(data: bytes) -> BlteBlock:
    """Mode N: stored, no compression."""
    return BlteBlock(b"N" + data, len(data))


def z_block(data: bytes) -> BlteBlock:
    """Mode Z: zlib-compressed."""
    return BlteBlock(b"Z" + zlib.compress(data), len(data))


def raw_block(encoded: bytes, logical_size: int = 0) -> BlteBlock:
    """A block with any mode byte, for the error paths (for example E, or an unknown mode)."""
    return BlteBlock(encoded, logical_size)


def blte_single(block: BlteBlock) -> bytes:
    """BLTE with headerSize 0: one block that runs to the end of the stream."""
    return b"BLTE" + (0).to_bytes(4, "big") + block.encoded


def blte_chunked(blocks: Sequence[BlteBlock]) -> bytes:
    """BLTE with a chunk table (table format 0x0F), one table entry per block."""
    header_size = 8 + 4 + 24 * len(blocks)
    table = bytearray(b"\x0f" + len(blocks).to_bytes(3, "big"))
    for block in blocks:
        table += len(block.encoded).to_bytes(4, "big")
        table += block.logical_size.to_bytes(4, "big")
        table += bytes(16)  # checksum, not verified by wowread
    body = b"".join(block.encoded for block in blocks)
    return b"BLTE" + header_size.to_bytes(4, "big") + bytes(table) + body


# --- Archives -----------------------------------------------------------------------------------------------------------

ENTRY_HEADER_SIZE = 30


def archive_entry_with_header(blte: bytes) -> bytes:
    """Layout 1: a 30-byte entry header, then the BLTE stream."""
    return bytes(ENTRY_HEADER_SIZE) + blte


# --- Local indices ------------------------------------------------------------------------------------------------------


def index_file(bucket: int, entries: Sequence[tuple[bytes, int, int, int]], *, version: int = 7) -> bytes:
    """A `.idx` file. Each entry is (ekey, archive, offset, size); only the first 9 bytes of the key are stored."""
    header = bytearray(0x28)
    header[0x00:0x04] = (16).to_bytes(4, "little")  # hash size (unused)
    header[0x08:0x0A] = version.to_bytes(2, "little")
    header[0x0A] = bucket
    header[0x0C:0x10] = bytes([4, 5, 9, 30])  # size, offset, key and offset-bit spec
    body = bytearray()
    for ekey, archive, offset, size in sorted(entries, key=lambda entry: entry[0][:9]):
        combined = (archive << 30) | offset
        body += ekey[:9] + combined.to_bytes(5, "big") + size.to_bytes(4, "little")
    header[0x20:0x24] = len(body).to_bytes(4, "little")
    return bytes(header) + bytes(body)


def index_name(bucket: int, number: int) -> str:
    """File name of a `.idx`: two hex characters of the bucket, then the version as eight hex characters."""
    return f"{bucket:02x}{number:08x}.idx"


# --- Encoding file ------------------------------------------------------------------------------------------------------


def encoding_file(pages: Sequence[Sequence[tuple[bytes, Sequence[bytes]]]], *, page_size_kb: int = 1) -> bytes:
    """An `EN` file with CKey pages only (the EKey table that follows them is not read by wowread).

    Each page lists (ckey, [ekeys]) sorted by ckey. The index holds each page's first key and the page MD5.
    """
    page_size = page_size_kb * 1024
    header = bytearray(0x16)
    header[0:2] = b"EN"
    header[2] = 1
    header[3] = 16
    header[4] = 16
    header[5:7] = page_size_kb.to_bytes(2, "big")
    header[7:9] = page_size_kb.to_bytes(2, "big")
    header[9:13] = len(pages).to_bytes(4, "big")
    header[0x12:0x16] = (0).to_bytes(4, "big")  # no ESpec block

    index = bytearray()
    body = bytearray()
    for entries in pages:
        page = bytearray()
        for ckey, ekeys in entries:
            page += bytes([len(ekeys)]) + (0).to_bytes(5, "big") + ckey + b"".join(ekeys)
        if len(page) > page_size:
            raise ValueError("entries do not fit in one encoding page")
        page += bytes(page_size - len(page))
        index += entries[0][0] + hashlib.md5(bytes(page)).digest()
        body += page
    return bytes(header) + bytes(index) + bytes(body)


# --- Root file ----------------------------------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class RootBlock:
    """One root block: sorted (FileDataID, content key) records and the block's locale and content flags."""

    records: Sequence[tuple[int, bytes]]
    locale: int = LOCALE_ENUS
    flags: int = 0
    name_hashes: bool = True


def root_file(
    blocks: Sequence[RootBlock],
    *,
    version: int = 2,
    total: int | None = None,
    named: int | None = None,
) -> bytes:
    """A `TSFM` root file. Version 2 uses 17-byte block headers (flags go in unk2); version 1 uses 12-byte ones."""
    record_count = sum(len(block.records) for block in blocks)
    total_count = record_count if total is None else total
    named_count = total_count if named is None else named
    header = bytearray(24)  # header size 24, as in this client build (4 bytes of padding)
    header[0:4] = b"TSFM"
    header[4:8] = (24).to_bytes(4, "little")
    header[8:12] = version.to_bytes(4, "little")
    header[12:16] = total_count.to_bytes(4, "little")
    header[16:20] = named_count.to_bytes(4, "little")

    out = bytearray(header)
    for block in blocks:
        deltas = bytearray()
        previous = -1
        keys = bytearray()
        names = bytearray()
        for file_data_id, ckey in block.records:
            deltas += (file_data_id - previous - 1).to_bytes(4, "little", signed=True)
            previous = file_data_id
            keys += ckey
            names += file_data_id.to_bytes(8, "little")
        count = len(block.records)
        if version >= 2:
            out += struct.pack("<IIIIB", count, block.locale, 0, block.flags, 0)
        else:
            out += struct.pack("<III", count, block.flags, block.locale)
        out += deltas + keys
        if block.name_hashes:
            out += names
    return bytes(out)


# --- WDT ----------------------------------------------------------------------------------------------------------------


def wdt_chunk(raw_id: str, payload: bytes) -> bytes:
    """A WDT chunk: the id is stored reversed on disk (`MAID` is written as `DIAM`), then a uint32 LE size."""
    return raw_id.encode("ascii")[::-1] + len(payload).to_bytes(4, "little") + payload


def maid_payload(records: Mapping[int, Sequence[int]]) -> bytes:
    """The MAID payload: 64 * 64 records of eight uint32 FileDataIDs. `records` maps the index (Y * 64 + X) to a row.

    Slots that are not in `records` stay all zero (empty).
    """
    out = bytearray(MAID_RECORDS * 32)
    for index, values in records.items():
        if len(values) != 8:
            raise ValueError("a MAID record has exactly eight FileDataIDs")
        out[index * 32 : index * 32 + 32] = struct.pack("<8I", *values)
    return bytes(out)


# --- .build.info and build config ---------------------------------------------------------------------------------------


def build_info(columns: Sequence[str], rows: Sequence[Sequence[str]]) -> str:
    """`.build.info` text: a header of `Name!TYPE:size` columns, then one pipe-separated row per product."""
    lines = ["|".join(columns)] + ["|".join(row) for row in rows]
    return "\n".join(lines) + "\n"


def build_config(values: Mapping[str, str]) -> str:
    return "".join(f"{key} = {value}\n" for key, value in values.items())
