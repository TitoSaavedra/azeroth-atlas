"""BLP texture decoding (native BLP2 raw BGRA and Pillow fallback for DXT/palettized textures)."""

from __future__ import annotations

import io
import struct

from PIL import Image
from PIL.BlpImagePlugin import BLPFormatError

from .errors import FormatError

_BLP2_HEADER_SIZE = 148
_BLP2_MAGIC = b"BLP2"
_BLP2_ENCODING_RAW_BGRA = 3


def decode_blp(data: bytes | memoryview) -> Image.Image:
    """Decode a BLP file into an RGBA image that the caller owns.

    Args:
        data: Raw BLP texture bytes or memoryview.

    Returns:
        Decoded Pillow image in ``RGBA`` mode.

    Raises:
        FormatError: If the BLP header is invalid, truncated, or Pillow cannot decode the payload.
    """
    if len(data) >= _BLP2_HEADER_SIZE and data[:4] == _BLP2_MAGIC and data[8] == _BLP2_ENCODING_RAW_BGRA:
        width, height = struct.unpack_from("<II", data, 12)
        (mip0_offset,) = struct.unpack_from("<I", data, 20)
        if width <= 0 or height <= 0:
            raise FormatError(f"BLP2 raw BGRA dimensions must be positive, got {width}x{height}")
        pixel_bytes = width * height * 4
        if mip0_offset + pixel_bytes > len(data):
            raise FormatError(
                f"BLP2 raw BGRA payload truncated: need {mip0_offset + pixel_bytes} bytes, got {len(data)}"
            )
        return Image.frombytes(
            "RGBA",
            (width, height),
            bytes(data[mip0_offset : mip0_offset + pixel_bytes]),
            "raw",
            "BGRA",
        )

    try:
        with Image.open(io.BytesIO(bytes(data))) as image:
            if image.format != "BLP":
                raise FormatError(f"expected a BLP texture, Pillow read {image.format!r}")
            return image.convert("RGBA")
    except FormatError:
        raise
    except (BLPFormatError, OSError, ValueError) as exc:
        raise FormatError(f"BLP texture could not be decoded: {exc}") from exc
