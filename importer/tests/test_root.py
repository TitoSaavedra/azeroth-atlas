"""Root file (TSFM): FileDataID deltas, locale preference (including the 0x173F6 mask), and the NoNameHash flag."""

import pytest
from builders import (
    LOCALE_ALL_CLIENT,
    LOCALE_ENUS,
    LOCALE_ESMX,
    NO_NAME_HASH_FLAG,
    RootBlock,
    root_file,
)

from wowread.errors import FormatError
from wowread.root import RootFile

LOCALE_DEDE = 0x0000_0020  # any locale that is neither enUS nor esMX


def _key(value: int) -> bytes:
    return bytes([value]) * 16


def test_ids_are_the_running_total_of_the_deltas() -> None:
    # Deltas 9, 0, 2 give the IDs 9, 10 and 13.
    records = [(9, _key(1)), (10, _key(2)), (13, _key(3))]
    root = RootFile(root_file([RootBlock(records, flags=0x40)]))

    decoded = list(root.iter_records())

    assert [record.file_data_id for record in decoded] == [9, 10, 13]
    assert [record.content_key for record in decoded] == [_key(1), _key(2), _key(3)]
    assert {record.locale_flags for record in decoded} == {LOCALE_ENUS}
    assert {record.content_flags for record in decoded} == {0x40}


def test_resolve_returns_the_content_key_of_each_requested_id() -> None:
    root = RootFile(root_file([RootBlock([(10, _key(0xA)), (13, _key(0xD)), (20, _key(0x14))])]))

    assert root.resolve({10, 13, 99}) == {10: _key(0xA), 13: _key(0xD)}


ESMX_BLOCK = RootBlock([(5, _key(0xE1))], locale=LOCALE_ESMX)
ENUS_BLOCK = RootBlock([(5, _key(0xE2))], locale=LOCALE_ENUS)
ALL_BLOCK = RootBlock([(5, _key(0xE3))], locale=LOCALE_ALL_CLIENT)


@pytest.mark.parametrize("order", [(0, 1, 2), (2, 1, 0)], ids=["file-order", "reversed-order"])
def test_the_all_locales_mask_wins_whatever_the_block_order(order: tuple[int, int, int]) -> None:
    blocks = [ESMX_BLOCK, ENUS_BLOCK, ALL_BLOCK]

    root = RootFile(root_file([blocks[index] for index in order]))

    assert root.resolve({5}) == {5: _key(0xE3)}


def test_enus_beats_esmx_when_there_is_no_generic_record() -> None:
    assert RootFile(root_file([ESMX_BLOCK, ENUS_BLOCK])).resolve({5}) == {5: _key(0xE2)}
    assert RootFile(root_file([ESMX_BLOCK])).resolve({5}) == {5: _key(0xE1)}


def test_the_all_locales_mask_of_this_build_counts_as_generic() -> None:
    generic = RootBlock([(5, _key(0x01))], locale=LOCALE_ALL_CLIENT)
    enus = RootBlock([(5, _key(0x02))], locale=LOCALE_ENUS)

    assert RootFile(root_file([enus, generic])).resolve({5}) == {5: _key(0x01)}


def test_a_mask_covering_both_enus_and_esmx_counts_as_generic() -> None:
    both = RootBlock([(5, _key(0x01))], locale=LOCALE_ENUS | LOCALE_ESMX)
    enus = RootBlock([(5, _key(0x02))], locale=LOCALE_ENUS)

    assert RootFile(root_file([enus, both])).resolve({5}) == {5: _key(0x01)}


def test_esmx_beats_any_other_locale() -> None:
    other = RootBlock([(5, _key(0x01))], locale=LOCALE_DEDE)
    esmx = RootBlock([(5, _key(0x02))], locale=LOCALE_ESMX)

    assert RootFile(root_file([other, esmx])).resolve({5}) == {5: _key(0x02)}


def test_no_name_hash_is_honored_when_names_are_optional() -> None:
    # total (3) differs from named (2), so block 1 has no name hashes and block 2 must still parse.
    blocks = [
        RootBlock([(1, _key(0x01)), (2, _key(0x02))], flags=NO_NAME_HASH_FLAG, name_hashes=False),
        RootBlock([(7, _key(0x07))]),
    ]
    root = RootFile(root_file(blocks, total=3, named=2))

    assert [record.file_data_id for record in root.iter_records()] == [1, 2, 7]
    assert root.resolve({7}) == {7: _key(0x07)}


def test_no_name_hash_flag_is_ignored_when_every_file_is_named() -> None:
    blocks = [RootBlock([(1, _key(0x01))], flags=NO_NAME_HASH_FLAG, name_hashes=True)]
    root = RootFile(root_file(blocks, total=1, named=1))

    assert root.resolve({1}) == {1: _key(0x01)}


def test_version_1_block_headers_are_read_too() -> None:
    block = RootBlock([(4, _key(0x04)), (6, _key(0x06))], locale=LOCALE_ESMX, flags=0x8)
    root = RootFile(root_file([block], version=1))

    records = list(root.iter_records())

    assert [record.file_data_id for record in records] == [4, 6]
    assert records[0].locale_flags == LOCALE_ESMX
    assert records[0].content_flags == 0x8


def test_a_file_without_the_root_magic_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="MFST/TSFM magic"):
        RootFile(b"NOPE" + bytes(60))


def test_a_block_that_runs_past_the_end_of_the_file_is_a_format_error() -> None:
    data = root_file([RootBlock([(1, _key(0x01)), (2, _key(0x02))])])
    root = RootFile(data[:-4])

    with pytest.raises(FormatError, match="runs past the end"):
        list(root.iter_records())


def test_resolve_candidates_orders_by_locale_and_deduplicates_keys() -> None:
    blocks = [
        RootBlock([(5, _key(0xA1))], locale=LOCALE_ESMX, flags=0x1),
        RootBlock([(5, _key(0xA2))], locale=LOCALE_ALL_CLIENT, flags=0x1),
        RootBlock([(5, _key(0xA3))], locale=LOCALE_ALL_CLIENT, flags=0x0),
        RootBlock([(5, _key(0xA2))], locale=LOCALE_ENUS, flags=0x2),
    ]
    root = RootFile(root_file(blocks))

    assert root.resolve_candidates({5, 99}) == {5: [_key(0xA2), _key(0xA3), _key(0xA1)]}
    assert root.resolve_candidates(set()) == {}
