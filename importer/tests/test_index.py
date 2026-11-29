"""Local `.idx` indices: bucket from the file name, highest version per bucket, entry decoding and key lookup."""

from pathlib import Path

import pytest
from builders import index_file, index_name

from wowread.errors import FormatError
from wowread.index import ArchiveLocation, LocalIndex


def _ekey(prefix: int, tail: int = 0) -> bytes:
    """A 16-byte encoding key whose first nine bytes are `prefix` repeated, then a tail byte."""
    return bytes([prefix]) * 9 + bytes([tail]) * 7


@pytest.fixture
def index_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "data"
    directory.mkdir()
    return directory


def test_bucket_comes_from_the_first_two_hex_characters_of_the_file_name(index_dir: Path) -> None:
    # `0f...` is bucket 15, and the header byte 0x0A has to agree with it.
    (index_dir / index_name(0x0F, 1)).write_bytes(index_file(0x0F, [(_ekey(0x11), 0, 0x40, 9)]))

    index = LocalIndex.load(index_dir)

    assert index.bucket_count == 1
    assert index.find(_ekey(0x11)) == ArchiveLocation(archive=0, offset=0x40, size=9)


def test_a_header_bucket_that_disagrees_with_the_file_name_is_a_format_error(index_dir: Path) -> None:
    (index_dir / index_name(0x0F, 1)).write_bytes(index_file(0x10, [(_ekey(0x11), 0, 0, 1)]))

    with pytest.raises(FormatError, match="header bucket 16 does not match"):
        LocalIndex.load(index_dir)


def test_only_the_highest_version_of_each_bucket_is_used(index_dir: Path) -> None:
    (index_dir / index_name(0x20, 1)).write_bytes(index_file(0x20, [(_ekey(0x21), 0, 0x10, 1)]))
    (index_dir / index_name(0x20, 2)).write_bytes(index_file(0x20, [(_ekey(0x22), 0, 0x20, 2)]))

    index = LocalIndex.load(index_dir)

    assert index.bucket_count == 1
    assert index.find(_ekey(0x22)) == ArchiveLocation(0, 0x20, 2)
    assert index.find(_ekey(0x21)) is None


def test_the_newest_version_wins_even_when_it_is_listed_first(index_dir: Path) -> None:
    (index_dir / index_name(0x20, 9)).write_bytes(index_file(0x20, [(_ekey(0x30), 1, 0x8, 4)]))
    (index_dir / index_name(0x20, 3)).write_bytes(index_file(0x20, [(_ekey(0x31), 2, 0x8, 4)]))

    index = LocalIndex.load(index_dir)

    assert index.find(_ekey(0x30)) == ArchiveLocation(1, 0x8, 4)
    assert index.find(_ekey(0x31)) is None


def test_entry_fields_decode_archive_offset_and_size(index_dir: Path) -> None:
    entries = [(_ekey(0x40), 3, 0x1234, 0x99), (_ekey(0x41), 5, (1 << 30) - 1, 0xFFFF_FFFF)]
    (index_dir / index_name(0x40, 1)).write_bytes(index_file(0x40, entries))

    index = LocalIndex.load(index_dir)

    assert index.find(_ekey(0x40)) == ArchiveLocation(archive=3, offset=0x1234, size=0x99)
    assert index.find(_ekey(0x41)) == ArchiveLocation(archive=5, offset=(1 << 30) - 1, size=0xFFFF_FFFF)


def test_lookup_uses_only_the_first_nine_bytes_of_the_ekey(index_dir: Path) -> None:
    (index_dir / index_name(0x50, 1)).write_bytes(index_file(0x50, [(_ekey(0x50, tail=0x01), 0, 0x100, 7)]))
    index = LocalIndex.load(index_dir)

    assert index.find(_ekey(0x50, tail=0xEE)) == ArchiveLocation(0, 0x100, 7)
    assert index.find(_ekey(0x51, tail=0x01)) is None


def test_binary_search_finds_every_entry_of_a_bucket(index_dir: Path) -> None:
    entries = [(_ekey(0x60 + step * 2), step % 4, step * 0x100, step + 1) for step in range(50)]
    (index_dir / index_name(0x60, 1)).write_bytes(index_file(0x60, entries))
    index = LocalIndex.load(index_dir)

    for ekey, archive, offset, size in entries:
        assert index.find(ekey) == ArchiveLocation(archive, offset, size)
    assert index.find(_ekey(0x61)) is None  # between two stored keys
    assert index.find(_ekey(0x5F)) is None  # before the first key
    assert index.find(_ekey(0xFF)) is None  # after the last key


def test_files_that_are_not_index_files_are_ignored(index_dir: Path) -> None:
    (index_dir / "README.txt").write_text("not an index", encoding="utf-8")
    (index_dir / index_name(0x70, 1)).write_bytes(index_file(0x70, [(_ekey(0x71), 0, 0, 1)]))

    assert LocalIndex.load(index_dir).bucket_count == 1


def test_a_directory_without_index_files_is_a_format_error(index_dir: Path) -> None:
    with pytest.raises(FormatError, match="no .idx files"):
        LocalIndex.load(index_dir)


def test_an_unsupported_index_version_is_a_format_error(index_dir: Path) -> None:
    (index_dir / index_name(0x80, 1)).write_bytes(index_file(0x80, [], version=8))

    with pytest.raises(FormatError, match="unsupported index version"):
        LocalIndex.load(index_dir)
