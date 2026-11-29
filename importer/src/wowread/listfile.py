"""Community listfile (`FDID;path` per line): download once into a cache file, then look names up.

The download is a plain HTTPS GET; callers may pass extra request headers (for example a W3C `traceparent`).
Lookups are case-insensitive. A `path_filter` keeps memory small when only part of the list is needed.
"""

from __future__ import annotations

import os
import shutil
import urllib.request
from collections.abc import Callable, Iterable, Mapping
from pathlib import Path

LISTFILE_URL = "https://github.com/wowdev/wow-listfile/releases/latest/download/community-listfile.csv"
_USER_AGENT = "wowread/0.1 (local read-only client importer)"


def ensure_downloaded(
    cache_file: Path,
    *,
    url: str = LISTFILE_URL,
    headers: Mapping[str, str] | None = None,
    timeout: float = 120.0,
) -> Path:
    """Download the listfile to `cache_file` unless it is already there. Returns the path."""
    if cache_file.is_file() and cache_file.stat().st_size > 0:
        return cache_file
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    request_headers = {"User-Agent": _USER_AGENT, **(headers or {})}
    temporary = cache_file.with_name(cache_file.name + ".part")
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=request_headers), timeout=timeout) as response:
            with temporary.open("wb") as target:
                shutil.copyfileobj(response, target, length=1024 * 1024)
        os.replace(temporary, cache_file)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    return cache_file


class Listfile:
    def __init__(self, fdid_by_path: dict[str, int]) -> None:
        self._fdid_by_path = fdid_by_path

    @classmethod
    def load(cls, csv_file: Path, *, path_filter: Callable[[str], bool] | None = None) -> Listfile:
        """Read `FDID;path` lines. Malformed lines are skipped (the community list has a few).

        `path_filter` receives the lowercase path and decides whether to keep the entry.
        """
        fdid_by_path: dict[str, int] = {}
        with csv_file.open("r", encoding="utf-8", errors="replace", newline="") as source:
            for line in source:
                fdid_text, separator, path = line.rstrip("\r\n").partition(";")
                if not separator or not fdid_text.isdigit() or not path:
                    continue
                lowered = path.lower()
                if path_filter is not None and not path_filter(lowered):
                    continue
                fdid_by_path[lowered] = int(fdid_text)
        return cls(fdid_by_path)

    def __len__(self) -> int:
        return len(self._fdid_by_path)

    def fdid_of(self, path: str) -> int | None:
        return self._fdid_by_path.get(path.lower())

    def paths_of(self, file_data_ids: Iterable[int]) -> dict[int, str]:
        """Reverse lookup for many IDs at once (one pass over the loaded entries)."""
        wanted = set(file_data_ids)
        return {fdid: path for path, fdid in self._fdid_by_path.items() if fdid in wanted}
