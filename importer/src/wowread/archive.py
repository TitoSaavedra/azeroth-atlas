"""Reader for the `data.NNN` archives. Each entry is a 30-byte header followed by a BLTE stream.

The index `size` covers the header too, so only the requested bytes are read (no archive is loaded whole).
File handles are opened lazily and kept until `close()`.
"""

from __future__ import annotations

from pathlib import Path
from types import TracebackType
from typing import BinaryIO

from .errors import FormatError
from .index import ArchiveLocation

ENTRY_HEADER_SIZE = 30


class ArchiveReader:
    def __init__(self, data_dir: Path) -> None:
        self._data_dir = data_dir
        self._handles: dict[int, BinaryIO] = {}

    def read(self, location: ArchiveLocation) -> memoryview:
        """Return the BLTE stream stored at `location` (the entry header is skipped)."""
        if location.size <= ENTRY_HEADER_SIZE:
            raise FormatError(f"archive entry of {location.size} bytes has no BLTE payload")
        handle = self._handle(location.archive)
        handle.seek(location.offset)
        raw = handle.read(location.size)
        if len(raw) != location.size:
            raise FormatError(f"data.{location.archive:03d} is truncated at offset {location.offset}")
        return memoryview(raw)[ENTRY_HEADER_SIZE:]

    def _handle(self, archive: int) -> BinaryIO:
        handle = self._handles.get(archive)
        if handle is None:
            # Read-only on purpose: the WoW install is mounted read-only and must never be written.
            handle = (self._data_dir / f"data.{archive:03d}").open("rb")
            self._handles[archive] = handle
        return handle

    def close(self) -> None:
        for handle in self._handles.values():
            handle.close()
        self._handles.clear()

    def __enter__(self) -> ArchiveReader:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()
