"""WDT map descriptor: the MAID chunk, its 8 FileDataIDs per ADT, and the Y * 64 + X index."""

import pytest
from builders import maid_payload, wdt_chunk

from wowread.errors import FormatError
from wowread.wdt import MapFileDataIDs, iter_chunks, maid_index, parse_maid


def test_each_record_holds_eight_fdids_and_the_minimap_is_the_eighth() -> None:
    wdt = wdt_chunk("MAID", maid_payload({1 * 64 + 2: [10, 20, 30, 40, 50, 60, 70, 80]}))

    records = parse_maid(wdt)

    assert records[1 * 64 + 2] == MapFileDataIDs(
        root_adt=10,
        obj0_adt=20,
        obj1_adt=30,
        tex0_adt=40,
        lod_adt=50,
        map_texture=60,
        map_texture_n=70,
        minimap_texture=80,
    )


def test_the_record_index_is_y_times_64_plus_x() -> None:
    assert maid_index(0, 0) == 0
    assert maid_index(63, 0) == 63
    assert maid_index(0, 1) == 64
    assert maid_index(5, 3) == 3 * 64 + 5


def test_coordinates_outside_the_grid_are_rejected() -> None:
    with pytest.raises(ValueError, match="out of range"):
        maid_index(64, 0)


def test_empty_slots_are_none_and_the_grid_has_4096_slots() -> None:
    records = parse_maid(wdt_chunk("MAID", maid_payload({0: [1, 2, 3, 4, 5, 6, 7, 8]})))

    assert len(records) == 64 * 64
    assert records[0] is not None
    assert all(record is None for record in records[1:])


def test_the_maid_chunk_is_found_after_other_chunks() -> None:
    wdt = wdt_chunk("MVER", (18).to_bytes(4, "little")) + wdt_chunk("MAID", maid_payload({0: [1] * 8}))

    assert [chunk_id for chunk_id, _ in iter_chunks(wdt)] == ["MVER", "MAID"]
    assert parse_maid(wdt)[0] == MapFileDataIDs(*([1] * 8))


def test_a_wdt_without_a_maid_chunk_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="no MAID chunk"):
        parse_maid(wdt_chunk("MVER", (18).to_bytes(4, "little")))


def test_a_chunk_that_runs_past_the_end_of_the_file_is_a_format_error() -> None:
    wdt = wdt_chunk("MAID", maid_payload({}))

    with pytest.raises(FormatError, match="runs past the end"):
        list(iter_chunks(wdt[:-10]))


def test_a_short_maid_payload_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="MAID chunk is 32 bytes"):
        parse_maid(wdt_chunk("MAID", bytes(32)))
