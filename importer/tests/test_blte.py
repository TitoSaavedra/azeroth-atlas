"""BLTE decoding: single and chunked streams, modes N and Z, and the errors for E, unknown modes and bad layouts."""

import pytest
from builders import blte_chunked, blte_single, n_block, raw_block, z_block

from wowread.blte import decode_blte, iter_blte_blocks
from wowread.errors import EncryptedBlockError, FormatError, UnsupportedBlockError


def test_single_block_in_mode_n_decodes_to_its_payload() -> None:
    assert decode_blte(blte_single(n_block(b"hello, azeroth"))) == b"hello, azeroth"


def test_single_block_in_mode_z_is_decompressed() -> None:
    payload = b"tile" * 1000

    assert decode_blte(blte_single(z_block(payload))) == payload


def test_chunked_stream_concatenates_its_blocks_in_order() -> None:
    stream = blte_chunked([n_block(b"first-"), z_block(b"second-"), n_block(b"third")])

    assert decode_blte(stream) == b"first-second-third"


def test_iter_yields_each_block_without_joining_them() -> None:
    stream = blte_chunked([n_block(b"aa"), z_block(b"bbb")])

    assert list(iter_blte_blocks(stream)) == [b"aa", b"bbb"]


def test_decoding_accepts_a_memoryview() -> None:
    assert decode_blte(memoryview(blte_single(n_block(b"view")))) == b"view"


def test_a_block_that_decodes_to_the_wrong_size_is_a_format_error() -> None:
    stream = blte_chunked([raw_block(b"N" + b"abcd", logical_size=3)])

    with pytest.raises(FormatError, match="decoded to 4 bytes, expected 3"):
        decode_blte(stream)


def test_invalid_zlib_data_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="invalid zlib"):
        decode_blte(blte_single(raw_block(b"Z" + b"\x00not-zlib", 0)))


ENCRYPTED_STREAMS = [
    blte_single(raw_block(b"E\x01\x02\x03", 3)),
    blte_chunked([n_block(b"ok"), raw_block(b"E\x00", 0)]),
]


@pytest.mark.parametrize("stream", ENCRYPTED_STREAMS, ids=["single", "second-block"])
def test_encrypted_blocks_raise_encrypted_block_error(stream: bytes) -> None:
    with pytest.raises(EncryptedBlockError, match="mode E"):
        decode_blte(stream)


@pytest.mark.parametrize("mode", ["4", "F"])
def test_lz4_and_recursive_blocks_are_unsupported(mode: str) -> None:
    with pytest.raises(UnsupportedBlockError, match="unsupported mode"):
        decode_blte(blte_single(raw_block(mode.encode() + b"data", 4)))


def test_an_unknown_mode_byte_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="unknown mode byte 0x58"):
        decode_blte(blte_single(raw_block(b"Xdata", 4)))


def test_a_stream_without_the_blte_magic_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="BLTE magic"):
        decode_blte(b"NOPE" + bytes(8))


def test_a_stream_shorter_than_its_fixed_header_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="BLTE magic"):
        decode_blte(b"BLT")


def test_a_chunk_table_that_disagrees_with_the_header_size_is_a_format_error() -> None:
    stream = bytearray(blte_chunked([n_block(b"abc"), n_block(b"def")]))
    stream[9:12] = (3).to_bytes(3, "big")  # claims three blocks, the header only has room for two

    with pytest.raises(FormatError, match="chunk table does not match"):
        decode_blte(bytes(stream))


def test_a_block_that_runs_past_the_end_of_the_stream_is_a_format_error() -> None:
    stream = blte_chunked([n_block(b"abcdef")])

    with pytest.raises(FormatError, match="runs past the end"):
        decode_blte(stream[:-3])

