"""Archive reading: both entry layouts seen in the client, and the errors for anything else."""

from pathlib import Path

import pytest
from builders import archive_entry_with_header, blte_single, n_block

from wowread.archive import ArchiveReader
from wowread.blte import decode_blte
from wowread.errors import FormatError
from wowread.index import ArchiveLocation

PAYLOAD = b"synthetic minimap bytes"


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "data"
    directory.mkdir()
    return directory


def _blte() -> bytes:
    return blte_single(n_block(PAYLOAD))


def test_layout_with_a_30_byte_entry_header_reads_the_blte_at_plus_30(data_dir: Path) -> None:
    entry = archive_entry_with_header(_blte())
    (data_dir / "data.000").write_bytes(b"\xaa" * 100 + entry + b"\xbb" * 50)

    with ArchiveReader(data_dir) as reader:
        stream = reader.read(ArchiveLocation(archive=0, offset=100, size=len(entry)))

    assert bytes(stream) == _blte()
    assert decode_blte(stream) == PAYLOAD


def test_layout_with_blte_directly_at_the_offset_uses_the_blte_size(data_dir: Path) -> None:
    blte = _blte()
    (data_dir / "data.001").write_bytes(b"\x00" * 64 + blte + b"\xcc" * 40)

    with ArchiveReader(data_dir) as reader:
        stream = reader.read(ArchiveLocation(archive=1, offset=64, size=len(blte)))

    assert bytes(stream) == blte
    assert decode_blte(stream) == PAYLOAD


def test_both_layouts_can_live_in_the_same_archive(data_dir: Path) -> None:
    blte = _blte()
    entry = archive_entry_with_header(blte)
    (data_dir / "data.002").write_bytes(entry + bytes(16) + blte)

    with ArchiveReader(data_dir) as reader:
        with_header = reader.read(ArchiveLocation(archive=2, offset=0, size=len(entry)))
        bare = reader.read(ArchiveLocation(archive=2, offset=len(entry) + 16, size=len(blte)))

    assert decode_blte(with_header) == PAYLOAD
    assert decode_blte(bare) == PAYLOAD


def test_neither_layout_is_a_format_error_naming_the_archive_and_offset(data_dir: Path) -> None:
    (data_dir / "data.003").write_bytes(bytes(8192))

    with ArchiveReader(data_dir) as reader:
        with pytest.raises(FormatError, match=r"data\.003 offset 4096 \(size 50\)"):
            reader.read(ArchiveLocation(archive=3, offset=4096, size=50))


def test_an_entry_that_runs_past_the_end_of_the_archive_is_a_format_error(data_dir: Path) -> None:
    blte = _blte()
    (data_dir / "data.004").write_bytes(blte)

    with ArchiveReader(data_dir) as reader:
        with pytest.raises(FormatError, match="data.004 is truncated at offset 0"):
            reader.read(ArchiveLocation(archive=4, offset=0, size=len(blte) + 100))


def test_reads_can_interleave_several_archives_in_one_session(data_dir: Path) -> None:
    blte = _blte()
    (data_dir / "data.000").write_bytes(blte + blte)
    (data_dir / "data.001").write_bytes(b"\x00" * 10 + blte)

    with ArchiveReader(data_dir) as reader:
        first = bytes(reader.read(ArchiveLocation(0, 0, len(blte))))
        other = bytes(reader.read(ArchiveLocation(1, 10, len(blte))))
        second = bytes(reader.read(ArchiveLocation(0, len(blte), len(blte))))

    assert first == other == second == blte
