"""Encoding file (`EN`): maps content keys (CKey, MD5 of the decoded file) to encoding keys (EKey, MD5 of the
stored BLTE). Used as `encoding = <ckey> <ekey>` in the build config, and for every lookup after the root.

Layout (big-endian): 0x16-byte header, ESpec string block, then the CKey page table (index + pages) and the
EKeySpec page table, which wowread does not use. Each index entry is the page's first key followed by the page MD5.
Pages are fixed size and hold variable-length entries, terminated by a zero key count.
"""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Iterable

from .errors import FormatError

_HEADER_SIZE = 0x16
_INDEX_ENTRY_SIZE = 0x20  # first key (16 bytes) + page MD5 (16 bytes) for 16-byte keys
_KEY_SIZE = 16
_CKEY_ENTRY_FIXED = 0x16  # keyCount (1) + file size (5) + ckey (16)


class EncodingFile:
    def __init__(self, data: bytes | memoryview) -> None:
        self._data = data if isinstance(data, bytes) else bytes(data)  # avoid a second copy of a large file
        view = self._data
        if len(view) < _HEADER_SIZE or view[:2] != b"EN":
            raise FormatError("encoding file does not start with the EN magic")
        if view[2] != 1:
            raise FormatError(f"unsupported encoding version {view[2]}")
        if view[3] != _KEY_SIZE or view[4] != _KEY_SIZE:
            raise FormatError("encoding file uses key sizes other than 16 bytes")

        ckey_page_size = int.from_bytes(view[5:7], "big") * 1024
        ckey_page_count = int.from_bytes(view[9:13], "big")
        espec_block_size = int.from_bytes(view[0x12:0x16], "big")

        index_start = _HEADER_SIZE + espec_block_size
        pages_start = index_start + ckey_page_count * _INDEX_ENTRY_SIZE
        pages_end = pages_start + ckey_page_count * ckey_page_size
        if pages_end > len(view):
            raise FormatError("encoding file is truncated before the end of the CKey page table")

        self._page_size = ckey_page_size
        self._pages_start = pages_start
        self._page_count = ckey_page_count
        self._first_keys = [
            view[index_start + i * _INDEX_ENTRY_SIZE : index_start + i * _INDEX_ENTRY_SIZE + _KEY_SIZE]
            for i in range(ckey_page_count)
        ]

    def lookup_many(self, ckeys: Iterable[bytes]) -> dict[bytes, bytes]:
        """Map each content key to its first encoding key. Keys that are not present are left out.

        Keys are grouped by page so each page is scanned at most once, whatever the number of keys.
        """
        wanted_by_page: dict[int, set[bytes]] = {}
        for ckey in ckeys:
            page = self._page_for(ckey)
            if page is not None:
                wanted_by_page.setdefault(page, set()).add(ckey)

        found: dict[bytes, bytes] = {}
        for page, wanted in wanted_by_page.items():
            found.update(self._scan_page(page, wanted))
        return found

    def lookup(self, ckey: bytes) -> bytes | None:
        return self.lookup_many([ckey]).get(ckey)

    def _page_for(self, ckey: bytes) -> int | None:
        position = bisect_right(self._first_keys, ckey) - 1
        return position if position >= 0 else None

    def _scan_page(self, page: int, wanted: set[bytes]) -> dict[bytes, bytes]:
        start = self._pages_start + page * self._page_size
        end = start + self._page_size
        data = self._data
        found: dict[bytes, bytes] = {}
        position = start
        while position + _CKEY_ENTRY_FIXED <= end:
            key_count = data[position]
            if key_count == 0:
                break  # padding at the end of the page
            ckey_start = position + 6
            entry_length = _CKEY_ENTRY_FIXED + key_count * _KEY_SIZE
            if position + entry_length > end:
                raise FormatError(f"encoding page {page} has an entry that runs past the page")
            ckey = data[ckey_start : ckey_start + _KEY_SIZE]
            if ckey in wanted and ckey not in found:
                ekey_start = position + _CKEY_ENTRY_FIXED
                found[ckey] = data[ekey_start : ekey_start + _KEY_SIZE]
            position += entry_length
        return found
