"""BLP texture decoding through Pillow (BLP2 DXT and palettized textures, which is what the minimap uses)."""

from __future__ import annotations

import io

from PIL import Image

from .errors import FormatError


def decode_blp(data: bytes | memoryview) -> Image.Image:
    """Decode a BLP file into an RGBA image that the caller owns."""
    try:
        with Image.open(io.BytesIO(bytes(data))) as image:
            if image.format != "BLP":
                raise FormatError(f"expected a BLP texture, Pillow read {image.format!r}")
            return image.convert("RGBA")
    except FormatError:
        raise
    except (OSError, ValueError) as exc:
        raise FormatError(f"BLP texture could not be decoded: {exc}") from exc
