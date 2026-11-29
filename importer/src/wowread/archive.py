"""Reader for the `data.NNN` archives.

An index entry points at one of two layouts, and the layout is detected from the bytes (not guessed from the entry):
- a 30-byte entry header followed by the BLTE stream (BLTE at offset + 30; the index size covers the header);
- the BLTE stream directly at the offset (the index size is the BLTE size). See
  `.me/research/blte-magic-failures/findings.md` for the evidence.

Only the requested bytes are read (no archive is loaded whole). File handles are opened lazily and kept until
`close()`.
"""

from __future__ import annotations

from pathlib import Path
from types import TracebackType
from typing import BinaryIO

from .errors import FormatError
from .index import ArchiveLocation

ENTRY_HEADER_SIZE = 30
BLTE_MAGIC = b"BLTE"


class ArchiveReader:
    def __init__(self, data_dir: Path) -> None:
        self._data_dir = data_dir
        self._handles: dict[int, BinaryIO] = {}

    def read(self, location: ArchiveLocation) -> memoryview:
        """Return the BLTE stream stored at `location`, whichever of the two layouts the entry uses."""
        handle = self._handle(location.archive)
        handle.seek(location.offset)
        raw = handle.read(location.size)
        if len(raw) != location.size:
            raise FormatError(f"data.{location.archive:03d} is truncated at offset {location.offset}")
        view = memoryview(raw)
        if raw[:4] == BLTE_MAGIC:
            return view  # layout 2: BLTE directly at the offset, size is the BLTE size
        if raw[ENTRY_HEADER_SIZE : ENTRY_HEADER_SIZE + 4] == BLTE_MAGIC:
            return view[ENTRY_HEADER_SIZE:]  # layout 1: 30-byte entry header, then BLTE
        raise FormatError(
            f"no BLTE stream at data.{location.archive:03d} offset {location.offset} (size {location.size})"
        )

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
