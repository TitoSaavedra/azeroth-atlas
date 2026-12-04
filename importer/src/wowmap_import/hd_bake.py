"""Full HD (1024 x 1024 px per ADT) terrain baker from `_tex0.adt` splat layers and root `.adt` shading.

Each ADT contains a 16 x 16 grid of `MCNK` chunks, and each chunk has:
- `MCLY` + `MCAL` texture layers and 64 x 64 alpha maps in `_tex0.adt`, referencing diffuse textures via `MDID`
  (where BLP alpha carries specular/roughness and must be discarded);
- `MCNR` (145 vertex normals) and optional `MCCV` (145 BGRA vertex colors) in the root `.adt` for directional relief
  shading and zone tinting.

Combining 16 x 64 = 1024 px per ADT gives 1:1 native alpha-map resolution without upscaling splat transitions.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from wowread.blp import decode_blp
from wowread.errors import FormatError
from wowread.wdt import iter_chunks

HD_ADT_SIZE = 1024
CHUNKS_PER_SIDE = 16
CHUNK_COUNT = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE
CHUNK_PX = 64
ALPHA_BYTES = CHUNK_PX * CHUNK_PX

_MCNK_HEADER_SIZE = 128
_MCNK_FLAGS_OFFSET = 0x00
_MCNK_FLAG_HIGH_RES_HOLES = 0x10000
_MCNK_HOLES_HIGH_RES_OFFSET = 0x14
_MCNK_HOLES_LOW_RES_OFFSET = 0x3C
_MCNK_POS_Z_OFFSET = 0x70
_MCLY_ENTRY = struct.Struct("<4I")
_MCLY_USE_ALPHA = 0x100
_MCLY_COMPRESSED_ALPHA = 0x200

_VERTEX_COUNT = 145
_MCVT_BYTES = _VERTEX_COUNT * 4
_MCNR_BYTES = _VERTEX_COUNT * 3
_MCCV_BYTES = _VERTEX_COUNT * 4

# Sun from the north-west and above in WoW MCNR space (n[0]=North, n[1]=West, n[2]=Up).
_SUN_RAW = np.array([0.45, 0.45, 0.77], dtype=np.float32)
_SUN_DIR = (_SUN_RAW / np.linalg.norm(_SUN_RAW)).astype(np.float32)
_FLAT_DIRECTIONAL = np.float32(0.58 + 0.42 * float(_SUN_DIR[2]))

_OUTER_INDICES = np.array([row * 17 + col for row in range(9) for col in range(9)], dtype=np.intp)
_INNER_INDICES = np.array([row * 17 + 9 + col for row in range(8) for col in range(8)], dtype=np.intp)

_SAMPLE_POS = (np.arange(CHUNK_PX, dtype=np.float32) + np.float32(0.5)) * np.float32(16.0 / CHUNK_PX)
_SAMPLE_I0 = np.floor(_SAMPLE_POS).astype(np.intp)
_SAMPLE_I1 = _SAMPLE_I0 + 1
_SAMPLE_FRAC = (_SAMPLE_POS - _SAMPLE_I0).astype(np.float32)


@dataclass(frozen=True, slots=True)
class Tex0Layer:
    """One terrain texture layer of an `MCNK` chunk inside `_tex0.adt`.

    Attributes:
        texture_index: Index into the `_tex0.adt` `MDID` FileDataID table.
        alpha: 64 x 64 `float32` blend weight in `[0.0, 1.0]`.
    """

    texture_index: int
    alpha: NDArray[np.float32]


@dataclass(frozen=True, slots=True)
class Tex0Adt:
    """Parsed texture layers of one `_tex0.adt` file.

    Attributes:
        mdid: Diffuse texture FileDataIDs from the `MDID` chunk (`0` indicates an empty slot).
        chunks: 256 chunk layer lists in row-major order (`chunk_y * 16 + chunk_x`).
    """

    mdid: list[int]
    chunks: list[list[Tex0Layer]]


@dataclass(frozen=True, slots=True)
class ChunkShading:
    """Per-chunk 64 x 64 lighting and vertex-color tint maps from the root `.adt`.

    Attributes:
        directional: 64 x 64 `float32` directional shading factor from `MCNR` normals.
        vertex_color: 64 x 64 x 3 `float32` RGB tint multiplier from `MCCV` (`1.0` when absent).
    """

    directional: NDArray[np.float32]
    vertex_color: NDArray[np.float32]


def extract_mdid(data: bytes | memoryview) -> list[int]:
    """Read only the `MDID` FileDataID table from a `_tex0.adt` file.

    Args:
        data: Raw bytes of the `_tex0.adt` file.

    Returns:
        List of diffuse texture FileDataIDs from `MDID`, or an empty list if `MDID` is absent.

    Raises:
        FormatError: If top-level chunks are truncated or `MDID` length is not a multiple of 4.
    """
    for chunk_id, payload in iter_chunks(data):
        if chunk_id == "MDID":
            if len(payload) % 4 != 0:
                raise FormatError(f"MDID chunk length {len(payload)} is not a multiple of 4")
            count = len(payload) // 4
            return list(struct.unpack(f"<{count}I", payload))
    return []


def decode_mcal_layer(
    mcal_payload: memoryview,
    offset: int,
    flags: int,
    next_offset: int | None = None,
) -> NDArray[np.float32]:
    """Decode one `MCAL` alpha layer into a 64 x 64 `float32` array in `[0.0, 1.0]`.

    Supports both uncompressed 8-bit big-alpha (`flags & 0x100`, 4096 bytes) and RLE-compressed 8-bit alpha
    (`flags & 0x300`).

    Args:
        mcal_payload: Payload bytes of the chunk's `MCAL` subchunk.
        offset: Starting byte offset of this layer inside `mcal_payload`.
        flags: `MCLY` layer flags bitmask.
        next_offset: Optional byte offset where the next layer begins (defaults to `len(mcal_payload)`).

    Returns:
        64 x 64 `float32` alpha map normalized to `[0.0, 1.0]`.

    Raises:
        FormatError: If `offset` is negative or past the end of `mcal_payload`.
    """
    if offset < 0 or offset > len(mcal_payload):
        raise FormatError(f"MCAL offset {offset} is out of range for {len(mcal_payload)} bytes")

    if flags & _MCLY_COMPRESSED_ALPHA:
        out = bytearray()
        pos = offset
        limit = len(mcal_payload)
        while len(out) < ALPHA_BYTES and pos < limit:
            ctrl = mcal_payload[pos]
            pos += 1
            count = ctrl & 0x7F
            if count == 0:
                break
            if ctrl & 0x80:
                if pos >= limit:
                    break
                value = mcal_payload[pos]
                pos += 1
                take = min(count, ALPHA_BYTES - len(out))
                out.extend([value] * take)
            else:
                take = min(count, limit - pos, ALPHA_BYTES - len(out))
                out.extend(mcal_payload[pos : pos + take])
                pos += take
        if len(out) < ALPHA_BYTES:
            out.extend(bytes(ALPHA_BYTES - len(out)))
        raw_alpha = np.frombuffer(out, dtype=np.uint8)
    else:
        end = len(mcal_payload) if next_offset is None else min(len(mcal_payload), max(offset, next_offset))
        available = mcal_payload[offset:end]
        if len(available) >= ALPHA_BYTES:
            raw_alpha = np.frombuffer(available[:ALPHA_BYTES], dtype=np.uint8)
        elif len(available) == ALPHA_BYTES // 2:
            # 4-bit packed fallback: two nibbles per byte, low nibble first.
            packed = np.frombuffer(available, dtype=np.uint8)
            unpacked = np.empty(ALPHA_BYTES, dtype=np.uint8)
            unpacked[0::2] = (packed & 0x0F) * 17
            unpacked[1::2] = ((packed >> 4) & 0x0F) * 17
            raw_alpha = unpacked
        else:
            padded = bytearray(available)
            padded.extend(bytes(ALPHA_BYTES - len(padded)))
            raw_alpha = np.frombuffer(padded, dtype=np.uint8)

    return (raw_alpha.reshape((CHUNK_PX, CHUNK_PX)).astype(np.float32) / np.float32(255.0)).astype(np.float32)


def parse_tex0_adt(data: bytes | memoryview) -> Tex0Adt:
    """Parse `MDID` and the 256 `MCNK` texture/alpha layers of a `_tex0.adt` file.

    Args:
        data: Raw bytes of the `_tex0.adt` file.

    Returns:
        Parsed `Tex0Adt` with `mdid` and 256 chunk layer lists.

    Raises:
        FormatError: If chunk framing is malformed or the file does not contain 256 `MCNK` chunks.
    """
    mdid: list[int] = []
    chunks: list[list[Tex0Layer]] = []

    for chunk_id, payload in iter_chunks(data):
        if chunk_id == "MDID":
            if len(payload) % 4 != 0:
                raise FormatError(f"MDID chunk length {len(payload)} is not a multiple of 4")
            count = len(payload) // 4
            mdid = list(struct.unpack(f"<{count}I", payload))
        elif chunk_id == "MCNK":
            raw_layers: list[tuple[int, int, int, int]] = []
            mcal_buf: memoryview | None = None
            for sub_id, sub_payload in iter_chunks(payload):
                if sub_id == "MCLY":
                    n_layers = len(sub_payload) // _MCLY_ENTRY.size
                    for i in range(n_layers):
                        raw_layers.append(_MCLY_ENTRY.unpack_from(sub_payload, i * _MCLY_ENTRY.size))
                elif sub_id == "MCAL":
                    mcal_buf = memoryview(sub_payload)

            chunk_layers: list[Tex0Layer] = []
            for idx, (tex_id, flags, mcal_off, _effect_id) in enumerate(raw_layers):
                if idx == 0:
                    chunk_layers.append(
                        Tex0Layer(texture_index=tex_id, alpha=np.ones((CHUNK_PX, CHUNK_PX), dtype=np.float32))
                    )
                    continue
                if not (flags & _MCLY_USE_ALPHA) or mcal_buf is None:
                    continue
                next_off = len(mcal_buf)
                for next_idx in range(idx + 1, len(raw_layers)):
                    if raw_layers[next_idx][1] & _MCLY_USE_ALPHA:
                        next_off = raw_layers[next_idx][2]
                        break
                alpha = decode_mcal_layer(mcal_buf, mcal_off, flags, next_off)
                chunk_layers.append(Tex0Layer(texture_index=tex_id, alpha=alpha))
            chunks.append(chunk_layers)

    if len(chunks) != CHUNK_COUNT:
        raise FormatError(f"_tex0.adt has {len(chunks)} MCNK chunks, expected {CHUNK_COUNT}")
    return Tex0Adt(mdid=mdid, chunks=chunks)


def parse_root_shading(data: bytes | memoryview) -> list[ChunkShading]:
    """Parse per-chunk 64 x 64 directional shading (`MCNR`) and vertex color tint (`MCCV`) from a root `.adt`.

    Args:
        data: Raw bytes of the root `.adt` file.

    Returns:
        List of 256 `ChunkShading` items in row-major chunk order (`chunk_y * 16 + chunk_x`).

    Raises:
        FormatError: If chunk framing is malformed, an `MCNK` header is truncated, or the chunk count is not 256.
    """
    shadings: list[ChunkShading] = []
    for chunk_id, payload in iter_chunks(data):
        if chunk_id != "MCNK":
            continue
        if len(payload) < _MCNK_HEADER_SIZE:
            raise FormatError(f"root MCNK payload is {len(payload)} bytes, expected at least {_MCNK_HEADER_SIZE}")

        directional: NDArray[np.float32] | None = None
        vertex_color: NDArray[np.float32] | None = None
        for sub_id, sub_payload in iter_chunks(payload[_MCNK_HEADER_SIZE:]):
            if sub_id == "MCNR" and len(sub_payload) >= _MCNR_BYTES:
                normals = np.frombuffer(sub_payload[:_MCNR_BYTES], dtype=np.int8).reshape((_VERTEX_COUNT, 3)).astype(
                    np.float32
                )
                norms = np.linalg.norm(normals, axis=1, keepdims=True)
                safe_norms = np.maximum(norms, np.float32(1e-6))
                unit = np.where(norms > np.float32(1e-6), normals / safe_norms, np.array([0.0, 0.0, 1.0], dtype=np.float32))
                dot = np.clip(unit @ _SUN_DIR, np.float32(0.0), np.float32(1.0))
                vertex_dir = (np.float32(0.58) + np.float32(0.42) * dot).astype(np.float32)
                directional = _interpolate_145_to_64(vertex_dir)
            elif sub_id == "MCCV" and len(sub_payload) >= _MCCV_BYTES:
                bgra = np.frombuffer(sub_payload[:_MCCV_BYTES], dtype=np.uint8).reshape((_VERTEX_COUNT, 4))
                rgb = bgra[:, (2, 1, 0)].astype(np.float32) / np.float32(127.0)
                vertex_color = _interpolate_145_to_64(rgb)

        if directional is None:
            directional = np.full((CHUNK_PX, CHUNK_PX), _FLAT_DIRECTIONAL, dtype=np.float32)
        if vertex_color is None:
            vertex_color = np.ones((CHUNK_PX, CHUNK_PX, 3), dtype=np.float32)
        shadings.append(ChunkShading(directional=directional, vertex_color=vertex_color))

    if len(shadings) != CHUNK_COUNT:
        raise FormatError(f"root .adt has {len(shadings)} MCNK chunks, expected {CHUNK_COUNT}")
    return shadings


def parse_root_heights(root_bytes: bytes | memoryview) -> NDArray[np.float32]:
    """Parse the 1024 x 1024 terrain height map in yards from a root `.adt` file.

    Extracts each `MCNK` header's `base_z` (`0x70`) plus its 145 `MCVT` vertex offsets and interpolates each chunk onto
    a 64 x 64 grid with `_interpolate_145_to_64` (falling back to flat `base_z` when `MCVT` is absent).

    Args:
        root_bytes: Raw bytes of the root `.adt` file.

    Returns:
        `1024 x 1024` `float32` array of terrain altitudes in yards.

    Raises:
        FormatError: If chunk framing is malformed, an `MCNK` header is truncated, or the chunk count is not 256.
    """
    heights = np.empty((HD_ADT_SIZE, HD_ADT_SIZE), dtype=np.float32)
    chunk_idx = 0
    for chunk_id, payload in iter_chunks(root_bytes):
        if chunk_id != "MCNK":
            continue
        if len(payload) < _MCNK_HEADER_SIZE:
            raise FormatError(f"root MCNK payload is {len(payload)} bytes, expected at least {_MCNK_HEADER_SIZE}")
        if chunk_idx >= CHUNK_COUNT:
            chunk_idx += 1
            continue

        (base_z,) = struct.unpack_from("<f", payload, _MCNK_POS_Z_OFFSET)
        chunk_heights: NDArray[np.float32] | None = None
        for sub_id, sub_payload in iter_chunks(payload[_MCNK_HEADER_SIZE:]):
            if sub_id == "MCVT" and len(sub_payload) >= _MCVT_BYTES:
                offsets = np.frombuffer(sub_payload[:_MCVT_BYTES], dtype="<f4").astype(np.float32)
                chunk_heights = _interpolate_145_to_64((np.float32(base_z) + offsets).astype(np.float32))
                break

        if chunk_heights is None:
            chunk_heights = np.full((CHUNK_PX, CHUNK_PX), np.float32(base_z), dtype=np.float32)

        chunk_y, chunk_x = divmod(chunk_idx, CHUNKS_PER_SIDE)
        y0, x0 = chunk_y * CHUNK_PX, chunk_x * CHUNK_PX
        heights[y0 : y0 + CHUNK_PX, x0 : x0 + CHUNK_PX] = chunk_heights
        chunk_idx += 1

    if chunk_idx != CHUNK_COUNT:
        raise FormatError(f"root .adt has {chunk_idx} MCNK chunks, expected {CHUNK_COUNT}")
    return heights


def parse_root_holes(root_bytes: bytes | memoryview) -> NDArray[np.bool_]:
    """Parse the 1024 x 1024 terrain hole mask (`MCNK.holes`) from a root `.adt` file.

    Supports both legacy 4 x 4 low-resolution holes (`holes_low_res` at `0x3C`, each bit covering 16 x 16 px) and
    WoW 5.3+ 8 x 8 high-resolution holes (`flags & 0x10000`, `holes_high_res` at `0x14`, each bit covering 8 x 8 px).

    Args:
        root_bytes: Raw bytes of the root `.adt` file.

    Returns:
        `1024 x 1024` `bool` array where `True` marks pixels inside an `MCNK` terrain hole.

    Raises:
        FormatError: If chunk framing is malformed, an `MCNK` header is truncated, or the chunk count is not 256.
    """
    holes = np.zeros((HD_ADT_SIZE, HD_ADT_SIZE), dtype=np.bool_)
    chunk_idx = 0
    for chunk_id, payload in iter_chunks(root_bytes):
        if chunk_id != "MCNK":
            continue
        if len(payload) < _MCNK_HEADER_SIZE:
            raise FormatError(f"root MCNK payload is {len(payload)} bytes, expected at least {_MCNK_HEADER_SIZE}")
        if chunk_idx >= CHUNK_COUNT:
            chunk_idx += 1
            continue

        (flags,) = struct.unpack_from("<I", payload, _MCNK_FLAGS_OFFSET)
        if flags & _MCNK_FLAG_HIGH_RES_HOLES:
            (hole_bits,) = struct.unpack_from("<Q", payload, _MCNK_HOLES_HIGH_RES_OFFSET)
            offset, byte_count, grid_side, scale = _MCNK_HOLES_HIGH_RES_OFFSET, 8, 8, 8
        else:
            (hole_bits,) = struct.unpack_from("<H", payload, _MCNK_HOLES_LOW_RES_OFFSET)
            offset, byte_count, grid_side, scale = _MCNK_HOLES_LOW_RES_OFFSET, 2, 4, 16

        if hole_bits:
            raw = np.frombuffer(payload[offset : offset + byte_count], dtype=np.uint8)
            grid = np.unpackbits(raw, bitorder="little").reshape((grid_side, grid_side)).astype(np.bool_)
            chunk_mask = np.repeat(np.repeat(grid, scale, axis=0), scale, axis=1)
            chunk_y, chunk_x = divmod(chunk_idx, CHUNKS_PER_SIDE)
            y0, x0 = chunk_y * CHUNK_PX, chunk_x * CHUNK_PX
            holes[y0 : y0 + CHUNK_PX, x0 : x0 + CHUNK_PX] = chunk_mask

        chunk_idx += 1

    if chunk_idx != CHUNK_COUNT:
        raise FormatError(f"root .adt has {chunk_idx} MCNK chunks, expected {CHUNK_COUNT}")
    return holes


@dataclass(frozen=True, slots=True)
class BakedAdt:
    """Result of baking one Full HD ADT from `_tex0.adt`, root shading, and diffuse BLP textures.

    Attributes:
        image: 1024 x 1024 RGB Pillow image of the baked terrain.
        mccv_luminance: 1024 x 1024 `float32` Rec.709 luminance (`0.2126*R + 0.7152*G + 0.0722*B`) of the
            interpolated `MCCV` vertex color (`1.0` where `MCCV` is absent).
    """

    image: Image.Image
    mccv_luminance: NDArray[np.float32]


def bake_hd_adt(
    tex0_bytes: bytes | memoryview,
    root_bytes: bytes | memoryview,
    textures_rgb: dict[int, bytes],
) -> BakedAdt:
    """Compose a 1024 x 1024 RGB image and MCCV luminance map for one ADT.

    Each BLP texture in `textures_rgb` is decoded to RGB (discarding its specular alpha channel) and scaled cleanly to
    64 x 64 (`LANCZOS`) once per unique FileDataID. Layers are alpha-blended per chunk and multiplied by `MCNR`
    directional shading and `MCCV` vertex tint. The interpolated `MCCV` Rec.709 luminance is returned alongside the
    image for optional coastline void fading (`1.0` where `MCCV` is absent).

    Args:
        tex0_bytes: Raw bytes of the `_tex0.adt` file.
        root_bytes: Raw bytes of the root `.adt` file.
        textures_rgb: Mapping from BLP FileDataID to raw BLP bytes.

    Returns:
        `BakedAdt` holding the 1024 x 1024 RGB Pillow image and the 1024 x 1024 `float32` MCCV luminance array.

    Raises:
        FormatError: If `_tex0.adt`, root `.adt`, or a referenced BLP texture is malformed.
    """
    tex0 = parse_tex0_adt(tex0_bytes)
    shadings = parse_root_shading(root_bytes)

    decoded_tiles: dict[int, NDArray[np.float32]] = {}
    canvas = np.zeros((HD_ADT_SIZE, HD_ADT_SIZE, 3), dtype=np.uint8)
    mccv_luminance = np.ones((HD_ADT_SIZE, HD_ADT_SIZE), dtype=np.float32)

    for chunk_idx in range(CHUNK_COUNT):
        chunk_layers = tex0.chunks[chunk_idx]
        accum = np.zeros((CHUNK_PX, CHUNK_PX, 3), dtype=np.float32)

        for layer_idx, layer in enumerate(chunk_layers):
            fdid = tex0.mdid[layer.texture_index] if 0 <= layer.texture_index < len(tex0.mdid) else 0
            if fdid == 0 or fdid not in textures_rgb:
                continue
            tile = decoded_tiles.get(fdid)
            if tile is None:
                rgb_img = decode_blp(textures_rgb[fdid]).convert("RGB").resize((CHUNK_PX, CHUNK_PX), Image.Resampling.LANCZOS)
                tile = np.asarray(rgb_img, dtype=np.float32)
                decoded_tiles[fdid] = tile

            if layer_idx == 0:
                accum = tile.copy()
            else:
                alpha = layer.alpha[..., None]
                accum = accum * (np.float32(1.0) - alpha) + tile * alpha

        shading = shadings[chunk_idx]
        vc = shading.vertex_color
        lit = accum * shading.directional[..., None] * vc
        chunk_lum = (
            np.float32(0.2126) * vc[..., 0]
            + np.float32(0.7152) * vc[..., 1]
            + np.float32(0.0722) * vc[..., 2]
        ).astype(np.float32)
        chunk_y, chunk_x = divmod(chunk_idx, CHUNKS_PER_SIDE)
        y0, x0 = chunk_y * CHUNK_PX, chunk_x * CHUNK_PX
        canvas[y0 : y0 + CHUNK_PX, x0 : x0 + CHUNK_PX] = np.clip(lit, 0.0, 255.0).astype(np.uint8)
        mccv_luminance[y0 : y0 + CHUNK_PX, x0 : x0 + CHUNK_PX] = chunk_lum

    return BakedAdt(image=Image.fromarray(canvas, mode="RGB"), mccv_luminance=mccv_luminance)


def _interpolate_145_to_64(values: NDArray[np.float32]) -> NDArray[np.float32]:
    """Interpolate a 145-vertex `MCNK` staggered grid (9x9 outer + 8x8 inner) onto a 64 x 64 chunk map.

    Args:
        values: Array of shape `(145,)` or `(145, C)` in `float32`.

    Returns:
        Bilinearly sampled `float32` array of shape `(64, 64)` or `(64, 64, C)`.
    """
    extra_shape = values.shape[1:]
    grid = np.empty((17, 17, *extra_shape), dtype=np.float32)
    grid[0::2, 0::2] = values[_OUTER_INDICES].reshape((9, 9, *extra_shape))
    grid[1::2, 1::2] = values[_INNER_INDICES].reshape((8, 8, *extra_shape))
    grid[0::2, 1::2] = np.float32(0.5) * (grid[0::2, 0:-2:2] + grid[0::2, 2::2])
    grid[1::2, 0::2] = np.float32(0.5) * (grid[0:-2:2, 0::2] + grid[2::2, 0::2])

    fy = _SAMPLE_FRAC[:, None]
    fx = _SAMPLE_FRAC[None, :]
    if extra_shape:
        fy = fy[..., None]
        fx = fx[..., None]

    top = grid[_SAMPLE_I0[:, None], _SAMPLE_I0[None, :]] * (np.float32(1.0) - fx) + (
        grid[_SAMPLE_I0[:, None], _SAMPLE_I1[None, :]] * fx
    )
    bot = grid[_SAMPLE_I1[:, None], _SAMPLE_I0[None, :]] * (np.float32(1.0) - fx) + (
        grid[_SAMPLE_I1[:, None], _SAMPLE_I1[None, :]] * fx
    )
    return (top * (np.float32(1.0) - fy) + bot * fy).astype(np.float32)
