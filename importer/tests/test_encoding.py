"""Encoding file: CKey pages, lookups that resolve to the first encoding key, and the errors for bad layouts."""

import pytest
from builders import encoding_file

from wowread.encoding import EncodingFile
from wowread.errors import FormatError


def _key(value: int) -> bytes:
    return bytes([value]) * 16


CK1, CK2, CK5 = _key(0x10), _key(0x20), _key(0x80)
EK1A, EK1B, EK2, EK5 = _key(0xA1), _key(0xA2), _key(0xB2), _key(0xC5)


@pytest.fixture
def encoding() -> EncodingFile:
    # Two pages: the first holds CK1 (two encoding keys) and CK2, the second holds CK5.
    data = encoding_file(
        [
            [(CK1, [EK1A, EK1B]), (CK2, [EK2])],
            [(CK5, [EK5])],
        ]
    )
    return EncodingFile(data)


def test_lookup_returns_the_first_encoding_key_of_a_content_key(encoding: EncodingFile) -> None:
    assert encoding.lookup(CK1) == EK1A
    assert encoding.lookup(CK2) == EK2


def test_a_content_key_on_a_later_page_is_found(encoding: EncodingFile) -> None:
    assert encoding.lookup(CK5) == EK5


def test_keys_that_are_not_in_the_file_resolve_to_none(encoding: EncodingFile) -> None:
    assert encoding.lookup(_key(0x05)) is None  # before the first key
    assert encoding.lookup(_key(0x25)) is None  # between two keys of the same page
    assert encoding.lookup(_key(0xF0)) is None  # after the last page


def test_lookup_many_groups_keys_by_page_and_leaves_out_the_missing_ones(encoding: EncodingFile) -> None:
    found = encoding.lookup_many([CK5, _key(0x25), CK1])

    assert found == {CK5: EK5, CK1: EK1A}


def test_a_file_cut_short_inside_its_page_table_is_a_format_error() -> None:
    data = encoding_file([[(CK1, [EK1A])], [(CK5, [EK5])]])

    with pytest.raises(FormatError, match="truncated before the end of the CKey page table"):
        EncodingFile(data[:-100])


def test_a_file_without_the_en_magic_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="EN magic"):
        EncodingFile(b"XX" + bytes(64))


def test_an_unsupported_version_is_a_format_error() -> None:
    data = bytearray(encoding_file([[(CK1, [EK1A])]]))
    data[2] = 2

    with pytest.raises(FormatError, match="unsupported encoding version 2"):
        EncodingFile(bytes(data))
