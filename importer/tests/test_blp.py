"""BLP texture decoding tests, including native BLP2 encoding 3 (raw BGRA)."""

from __future__ import annotations

import struct

import pytest

from wowread.blp import decode_blp
from wowread.errors import FormatError


def _build_blp2(
    *,
    encoding: int,
    width: int,
    height: int,
    mip0_offset: int,
    payload: bytes,
) -> bytes:
    """Build a synthetic BLP2 file with a single mip level for testing.

    Args:
        encoding: BLP2 encoding byte (1=palettized, 2=DXT, 3=raw BGRA).
        width: Texture width in pixels.
        height: Texture height in pixels.
        mip0_offset: Byte offset of mip level 0 from the start of the file.
        payload: Raw pixel payload to place at ``mip0_offset``.

    Returns:
        Complete synthetic BLP2 byte stream.
    """
    header = bytearray(148)
    struct.pack_into("<4sIBBBBII", header, 0, b"BLP2", 1, encoding, 8, 0, 0, width, height)
    struct.pack_into("<I", header, 20, mip0_offset)
    struct.pack_into("<I", header, 84, len(payload))
    if mip0_offset > len(header):
        header.extend(bytes(mip0_offset - len(header)))
    return bytes(header) + payload


def test_decode_blp2_raw_bgra_swaps_channels_to_rgba() -> None:
    """BLP2 encoding 3 decodes raw BGRA pixels into RGBA channel order."""
    # Pixels in BGRA order: (B, G, R, A)
    bgra_pixels = bytes([
        10, 20, 30, 255,
        40, 50, 60, 128,
        70, 80, 90, 0,
        200, 150, 100, 64,
    ])
    blp = _build_blp2(encoding=3, width=2, height=2, mip0_offset=148, payload=bgra_pixels)

    image = decode_blp(blp)

    assert image.mode == "RGBA"
    assert image.size == (2, 2)
    assert image.getpixel((0, 0)) == (30, 20, 10, 255)
    assert image.getpixel((1, 0)) == (60, 50, 40, 128)
    assert image.getpixel((0, 1)) == (90, 80, 70, 0)
    assert image.getpixel((1, 1)) == (100, 150, 200, 64)


def test_decode_blp2_raw_bgra_accepts_memoryview_and_custom_mip_offset() -> None:
    """BLP2 encoding 3 respects non-148 mip0 offsets and memoryview inputs."""
    bgra_pixels = bytes([5, 15, 25, 250])
    blp = _build_blp2(encoding=3, width=1, height=1, mip0_offset=1172, payload=bgra_pixels)

    image = decode_blp(memoryview(blp))

    assert image.mode == "RGBA"
    assert image.size == (1, 1)
    assert image.getpixel((0, 0)) == (25, 15, 5, 250)


def test_decode_blp2_raw_bgra_rejects_zero_dimensions() -> None:
    """BLP2 encoding 3 raises FormatError when width or height is zero."""
    blp = _build_blp2(encoding=3, width=0, height=2, mip0_offset=148, payload=b"")

    with pytest.raises(FormatError, match="dimensions must be positive"):
        decode_blp(blp)


def test_decode_blp2_raw_bgra_rejects_truncated_payload() -> None:
    """BLP2 encoding 3 raises FormatError when payload runs past the end of data."""
    blp = _build_blp2(encoding=3, width=2, height=2, mip0_offset=148, payload=bytes(15))

    with pytest.raises(FormatError, match="truncated"):
        decode_blp(blp)


def test_decode_blp_wraps_pillow_blp_format_error() -> None:
    """Unsupported Pillow BLP encodings raise FormatError instead of BLPFormatError."""
    blp = _build_blp2(encoding=99, width=1, height=1, mip0_offset=148, payload=bytes(4))

    with pytest.raises(FormatError, match="could not be decoded"):
        decode_blp(blp)
