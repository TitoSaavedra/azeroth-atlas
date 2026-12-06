"""Unit tests for `CascStorage` FileDataID variant resolution."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from wowread.errors import MissingFileError
from wowread.storage import CascStorage


def _storage(preferred: bytes | None, local: bytes | None, local_index: set[bytes]) -> CascStorage:
    """Build a `CascStorage` whose resolution methods are stubbed.

    Args:
        preferred: Encoding key returned by `locate_fdids`, or None when the ID is unknown.
        local: Encoding key returned by `locate_local_fdids`, or None when nothing is installed.
        local_index: Encoding keys that the fake local index contains.

    Returns:
        A storage instance with only the attributes `read_fdid` touches.
    """
    storage = object.__new__(CascStorage)
    storage.locate_fdids = lambda ids: {} if preferred is None else {7: preferred}  # type: ignore[method-assign]
    storage.locate_local_fdids = lambda ids: {} if local is None else {7: local}  # type: ignore[method-assign]
    storage.read_ekey = lambda ekey: b"data:" + ekey  # type: ignore[method-assign]
    storage._index = SimpleNamespace(find=lambda ekey: object() if ekey in local_index else None)  # type: ignore[attr-defined]
    return storage


def test_read_fdid_uses_the_preferred_variant_when_it_is_installed() -> None:
    """The best locale wins while it is available locally."""
    storage = _storage(b"preferred", b"local", {b"preferred", b"local"})
    assert storage.read_fdid(7) == b"data:preferred"


def test_read_fdid_falls_back_to_an_installed_variant() -> None:
    """A missing preferred locale does not hide a variant that is already installed."""
    storage = _storage(b"preferred", b"local", {b"local"})
    assert storage.read_fdid(7) == b"data:local"


def test_read_fdid_reports_a_file_present_only_in_remote_archives() -> None:
    """An ID known to the root but absent from every local index raises a clear error."""
    storage = _storage(b"preferred", None, set())
    with pytest.raises(MissingFileError, match="not in the local archives"):
        storage.read_fdid(7)


def test_read_fdid_reports_an_unknown_file_data_id() -> None:
    """An ID that the root cannot resolve reports the more specific error."""
    storage = _storage(None, None, set())
    with pytest.raises(MissingFileError, match="not in the root"):
        storage.read_fdid(7)
