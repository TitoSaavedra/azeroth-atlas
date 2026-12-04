"""Modern root file (`MFST`, stored on disk as `TSFM`): maps FileDataIDs to content keys.

Header: magic (4 bytes), header size (uint32 LE), format version (uint32 LE), total file count and named file
count (uint32 LE each), then padding up to the header size. Blocks follow. Each block starts with a record count
and its flags, then FileDataID deltas (int32 LE: the ID is previous + 1 + delta), then one 16-byte content key per
record, then one uint64 name hash per record unless the block has the NoNameHash flag and names are optional.

Version 2 block header (17 bytes): count, locale flags, unk1, unk2 (uint32 LE), unk3 (uint8). The content flags are
rebuilt as unk1 | unk2 | (unk3 << 17). Version 1 block header (12 bytes): count, content flags, locale flags.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from struct import Struct, unpack_from

from .errors import FormatError

MAGIC_ON_DISK = b"TSFM"
MAGIC_ALT = b"MFST"

NO_NAME_HASH_FLAG = 0x1000_0000
LOCALE_ENUS = 0x0000_0002
LOCALE_ESMX = 0x0000_1000
LOCALE_ALL = 0xFFFF_FFFF

_HEADER = Struct("<4sIIII")
_BLOCK_V1 = Struct("<III")
_BLOCK_V2 = Struct("<IIIIB")
_KEY_SIZE = 16
_NAME_HASH_SIZE = 8


@dataclass(frozen=True, slots=True)
class RootRecord:
    file_data_id: int
    content_key: bytes
    locale_flags: int
    content_flags: int


@dataclass(frozen=True, slots=True)
class _Block:
    count: int
    locale_flags: int
    content_flags: int
    deltas_start: int
    keys_start: int
    end: int


class RootFile:
    def __init__(self, data: bytes | memoryview) -> None:
        self._data = data if isinstance(data, bytes) else bytes(data)  # avoid a second copy of a large file
        if len(self._data) < _HEADER.size or self._data[:4] not in (MAGIC_ON_DISK, MAGIC_ALT):
            raise FormatError("root file does not start with the MFST/TSFM magic")
        _, header_size, self._version, total_count, named_count = _HEADER.unpack_from(self._data, 0)
        if header_size < _HEADER.size or header_size > len(self._data):
            raise FormatError(f"root header size {header_size} is out of range")
        self._allow_unnamed = total_count != named_count
        self._blocks_start = header_size

    def iter_records(self) -> Iterator[RootRecord]:
        """Yield every record in file order (allocates one object per record; prefer `resolve` for lookups)."""
        data = self._data
        for block in self._iter_blocks():
            file_data_id = -1
            deltas = unpack_from(f"<{block.count}i", data, block.deltas_start)
            for index, delta in enumerate(deltas):
                file_data_id += 1 + delta
                key_start = block.keys_start + index * _KEY_SIZE
                yield RootRecord(
                    file_data_id, data[key_start : key_start + _KEY_SIZE], block.locale_flags, block.content_flags
                )

    def resolve(self, file_data_ids: set[int]) -> dict[int, bytes]:
        """Return the content key for each wanted FileDataID in one pass over the file.

        When a FileDataID has several records, the record with the most preferred locale wins: generic (all
        locales, or a mask covering both enUS and esMX), then enUS, then esMX, then anything else.
        """
        data = self._data
        best: dict[int, tuple[int, bytes]] = {}
        for block in self._iter_blocks():
            rank = _locale_rank(block.locale_flags)
            file_data_id = -1
            deltas = unpack_from(f"<{block.count}i", data, block.deltas_start)
            for index, delta in enumerate(deltas):
                file_data_id += 1 + delta
                if file_data_id not in file_data_ids:
                    continue
                current = best.get(file_data_id)
                if current is not None and current[0] <= rank:
                    continue
                key_start = block.keys_start + index * _KEY_SIZE
                best[file_data_id] = (rank, data[key_start : key_start + _KEY_SIZE])
        return {fdid: content_key for fdid, (_, content_key) in best.items()}

    def resolve_candidates(self, file_data_ids: set[int]) -> dict[int, list[bytes]]:
        """Return all content keys for each requested FileDataID ordered by locale preference.

        Records are ordered from best locale rank (generic, then enUS, then esMX, then other) to worst, preserving
        file order within the same locale rank and deduplicating identical content keys.

        Args:
            file_data_ids: Set of FileDataIDs to resolve.

        Returns:
            Mapping from each found FileDataID to an ordered list of candidate 16-byte content keys.
        """
        if not file_data_ids:
            return {}
        data = self._data
        candidates: dict[int, list[tuple[int, bytes]]] = {}
        for block in self._iter_blocks():
            rank = _locale_rank(block.locale_flags)
            file_data_id = -1
            deltas = unpack_from(f"<{block.count}i", data, block.deltas_start)
            for index, delta in enumerate(deltas):
                file_data_id += 1 + delta
                if file_data_id not in file_data_ids:
                    continue
                key_start = block.keys_start + index * _KEY_SIZE
                ckey = data[key_start : key_start + _KEY_SIZE]
                candidates.setdefault(file_data_id, []).append((rank, ckey))

        ordered: dict[int, list[bytes]] = {}
        for fdid, items in candidates.items():
            items.sort(key=lambda item: item[0])
            seen: set[bytes] = set()
            unique_keys: list[bytes] = []
            for _, ckey in items:
                if ckey not in seen:
                    seen.add(ckey)
                    unique_keys.append(ckey)
            ordered[fdid] = unique_keys
        return ordered

    def _iter_blocks(self) -> Iterator[_Block]:
        data = self._data
        position = self._blocks_start
        while position < len(data):
            count, locale_flags, content_flags, position = self._read_block_header(position)
            deltas_start = position
            keys_start = deltas_start + 4 * count
            names_start = keys_start + _KEY_SIZE * count
            has_names = not (self._allow_unnamed and content_flags & NO_NAME_HASH_FLAG)
            end = names_start + (_NAME_HASH_SIZE * count if has_names else 0)
            if end > len(data):
                raise FormatError("root block runs past the end of the file")
            yield _Block(count, locale_flags, content_flags, deltas_start, keys_start, end)
            position = end

    def _read_block_header(self, position: int) -> tuple[int, int, int, int]:
        """Return (record count, locale flags, content flags, position after the header)."""
        data = self._data
        if self._version >= 2:
            if position + _BLOCK_V2.size > len(data):
                raise FormatError("root block header is truncated")
            count, locale_flags, unk1, unk2, unk3 = _BLOCK_V2.unpack_from(data, position)
            return count, locale_flags, unk1 | unk2 | (unk3 << 17), position + _BLOCK_V2.size
        if position + _BLOCK_V1.size > len(data):
            raise FormatError("root block header is truncated")
        count, content_flags, locale_flags = _BLOCK_V1.unpack_from(data, position)
        return count, locale_flags, content_flags, position + _BLOCK_V1.size


def _locale_rank(locale_flags: int) -> int:
    """0 = generic (all locales, or a mask that covers both enUS and esMX), 1 = enUS, 2 = esMX, 3 = other."""
    if locale_flags == LOCALE_ALL or (locale_flags & LOCALE_ENUS and locale_flags & LOCALE_ESMX):
        return 0
    if locale_flags & LOCALE_ENUS:
        return 1
    if locale_flags & LOCALE_ESMX:
        return 2
    return 3
