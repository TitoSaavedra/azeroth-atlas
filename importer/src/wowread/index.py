"""Local `.idx` indices in `Data/data/`.

Each file covers one bucket: the first two hex characters of its name, which match header byte 0x0A. Only the highest version per bucket is used.
Header (little-endian): hash size at 0x00, version (uint16, must be 7) at 0x08, bucket at 0x0A, entry spec bytes
at 0x0C (size 4, offset 5, key 9, offset bits 30) and EntriesSize (uint32) at 0x20. Entries start at 0x28.
Each 18-byte entry is: 9-byte key prefix, 5-byte big-endian offset (top bits are the archive number, low 30 bits
the byte offset), 4-byte little-endian size. Entries are sorted by key, so lookups are binary searches.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from .errors import FormatError

_HEADER_SIZE = 0x28
_ENTRY_SIZE = 18
_KEY_SIZE = 9
_OFFSET_SIZE = 5
_SIZE_SIZE = 4
_OFFSET_BITS = 30
_INDEX_VERSION = 7
_FILE_NAME = re.compile(r"^([0-9a-f]{2})([0-9a-f]{8})\.idx$")


@dataclass(frozen=True, slots=True)
class ArchiveLocation:
    """Where an encoded file sits: `data.<archive:03d>` at `offset`, `size` bytes including the 30-byte header."""

    archive: int
    offset: int
    size: int


class LocalIndex:
    """Maps the first 9 bytes of an EKey to an archive location."""

    def __init__(self, buckets: list[bytes]) -> None:
        self._buckets = buckets

    @classmethod
    def load(cls, data_dir: Path) -> LocalIndex:
        """Load the newest `.idx` of every bucket found in `data_dir` (typically `Data/data`)."""
        newest: dict[int, tuple[int, Path]] = {}
        for path in data_dir.iterdir():
            match = _FILE_NAME.match(path.name)
            if not match:
                continue
            # Name = bucket byte (2 hex chars, equal to header byte 0x0A) + version (8 hex chars).
            bucket = int(match.group(1), 16)
            version = int(match.group(2), 16)
            if bucket not in newest or version > newest[bucket][0]:
                newest[bucket] = (version, path)
        if not newest:
            raise FormatError(f"no .idx files found in {data_dir.name}/")

        buckets = [_read_entries(path, expected_bucket=bucket) for bucket, (_, path) in sorted(newest.items())]
        return cls(buckets)

    @property
    def bucket_count(self) -> int:
        return len(self._buckets)

    def find(self, ekey: bytes) -> ArchiveLocation | None:
        """Return the archive location of `ekey` (16 bytes; only the first 9 are used), or None."""
        prefix = ekey[:_KEY_SIZE]
        for entries in self._buckets:
            position = _binary_search(entries, prefix)
            if position is not None:
                return _decode_entry(entries, position)
        return None


def _read_entries(path: Path, *, expected_bucket: int) -> bytes:
    raw = path.read_bytes()
    if len(raw) < _HEADER_SIZE:
        raise FormatError(f"{path.name} is shorter than its header")
    if int.from_bytes(raw[8:10], "little") != _INDEX_VERSION:
        raise FormatError(f"{path.name} has an unsupported index version")
    if raw[10] != expected_bucket:
        raise FormatError(f"{path.name} header bucket {raw[10]} does not match its file name")
    spec = (raw[12], raw[13], raw[14], raw[15])
    if spec != (_SIZE_SIZE, _OFFSET_SIZE, _KEY_SIZE, _OFFSET_BITS):
        raise FormatError(f"{path.name} has an unexpected entry spec {spec}")

    entries_size = int.from_bytes(raw[0x20:0x24], "little")
    if entries_size % _ENTRY_SIZE != 0 or _HEADER_SIZE + entries_size > len(raw):
        raise FormatError(f"{path.name} has an invalid entries size {entries_size}")
    return raw[_HEADER_SIZE : _HEADER_SIZE + entries_size]


def _binary_search(entries: bytes, prefix: bytes) -> int | None:
    low, high = 0, len(entries) // _ENTRY_SIZE
    while low < high:
        middle = (low + high) // 2
        start = middle * _ENTRY_SIZE
        key = entries[start : start + _KEY_SIZE]
        if key < prefix:
            low = middle + 1
        elif key > prefix:
            high = middle
        else:
            return start
    return None


def _decode_entry(entries: bytes, start: int) -> ArchiveLocation:
    combined = int.from_bytes(entries[start + _KEY_SIZE : start + _KEY_SIZE + _OFFSET_SIZE], "big")
    size = int.from_bytes(entries[start + _KEY_SIZE + _OFFSET_SIZE : start + _ENTRY_SIZE], "little")
    return ArchiveLocation(
        archive=combined >> _OFFSET_BITS,
        offset=combined & ((1 << _OFFSET_BITS) - 1),
        size=size,
    )
