"""Tests for Full HD terrain baking (`hd_bake.py`) and `encode_hd_adt` (`tiles.py`)."""

from __future__ import annotations

import struct
from pathlib import Path

import numpy as np
import pytest
from builders import wdt_chunk
from PIL import Image

from wowmap_import.hd_bake import (
    ALPHA_BYTES,
    CHUNK_COUNT,
    CHUNK_PX,
    HD_ADT_SIZE,
    bake_hd_adt,
    extract_mdid,
    parse_root_heights,
    parse_root_holes,
    parse_root_shading,
    parse_tex0_adt,
)
from wowmap_import.pyramid import build_pyramid
from wowmap_import.settings import Settings
from wowmap_import.terrain import AdtPlan, TerrainStats, _write_base_tiles
from wowmap_import.tiles import (
    MAX_ZOOM,
    MIN_ZOOM,
    TILE_SIZE,
    _bleed_edge_rgb,
    _fade_void_black,
    _fade_void_mccv,
    encode_hd_adt,
    tile_file,
)
from wowmap_import.world import placement_of, world_cell
from wowread.adt import CELLS_PER_SIDE, NO_LIQUID
from wowread.errors import FormatError


def _solid_blp(rgb: tuple[int, int, int], *, size: int = 64, alpha: int = 25) -> bytes:
    """Build a minimal valid BLP2 palettized texture with an arbitrary alpha byte.

    Args:
        rgb: Solid `(R, G, B)` color to store at palette index 0.
        size: Width and height in pixels.
        alpha: Specular/alpha byte written in the alpha plane.

    Returns:
        Raw BLP2 file bytes."""
    r, g, b = rgb
    palette = bytearray(1024)
    palette[0:4] = bytes([b, g, r, 255])
    pixels = bytes(size * size)
    alpha_plane = bytes([alpha]) * (size * size)
    payload = pixels + alpha_plane
    offsets = [148 + 1024] + [0] * 15
    lengths = [len(payload)] + [0] * 15
    header = struct.pack("<4sIBBBBII16I16I", b"BLP2", 1, 1, 8, 0, 0, size, size, *offsets, *lengths)
    return header + bytes(palette) + payload


def _rle_encode_4096(values: bytes) -> bytes:
    """Encode a 4096-byte buffer using WoW MCAL RLE (`0x80` fill runs + literal runs).

    Args:
        values: Uncompressed 4096-byte alpha map.

    Returns:
        RLE-compressed byte stream."""
    out = bytearray()
    i = 0
    while i < len(values):
        run_val = values[i]
        run_len = 1
        while i + run_len < len(values) and values[i + run_len] == run_val and run_len < 127:
            run_len += 1
        if run_len >= 3:
            out.append(0x80 | run_len)
            out.append(run_val)
            i += run_len
        else:
            lit_start = i
            lit_len = 0
            while i < len(values) and lit_len < 127:
                # Stop literal run if a fill run of >=3 starts here.
                if i + 2 < len(values) and values[i] == values[i + 1] == values[i + 2]:
                    break
                i += 1
                lit_len += 1
            out.append(lit_len)
            out.extend(values[lit_start : lit_start + lit_len])
    return bytes(out)


def _tex0_adt(
    mdid: list[int],
    chunk_layers: dict[int, tuple[list[tuple[int, int, int, int]], bytes]] | None = None,
) -> bytes:
    """Build a synthetic `_tex0.adt` with `MDID` and 256 `MCNK` chunks.

    Args:
        mdid: List of FileDataIDs for the `MDID` chunk.
        chunk_layers: Optional per-chunk `(mcly_entries, mcal_bytes)` overrides keyed by chunk index `0..255`.

    Returns:
        Raw `_tex0.adt` bytes."""
    parts = [wdt_chunk("MDID", struct.pack(f"<{len(mdid)}I", *mdid))]
    overrides = chunk_layers or {}
    for idx in range(CHUNK_COUNT):
        if idx in overrides:
            layers, mcal = overrides[idx]
        else:
            layers, mcal = [(0, 0, 0, 0)], b""
        mcly_payload = b"".join(struct.pack("<4I", *entry) for entry in layers)
        subchunks = wdt_chunk("MCLY", mcly_payload)
        if mcal:
            subchunks += wdt_chunk("MCAL", mcal)
        parts.append(wdt_chunk("MCNK", subchunks))
    return b"".join(parts)


def _root_adt(
    *,
    chunk_normals: dict[int, list[tuple[int, int, int]]] | None = None,
    chunk_mccv: dict[int, list[tuple[int, int, int, int]]] | None = None,
    chunk_base_z: dict[int, float] | None = None,
    chunk_mcvt: dict[int, list[float]] | None = None,
    chunk_flags: dict[int, int] | None = None,
    chunk_holes_low_res: dict[int, int] | None = None,
    chunk_holes_high_res: dict[int, int] | None = None,
    default_normal: tuple[int, int, int] = (0, 0, 127),
    default_base_z: float = 0.0,
) -> bytes:
    """Build a synthetic root `.adt` with 256 `MCNK` chunks containing `MCVT`, `MCNR`, and optional `MCCV`.

    Args:
        chunk_normals: Optional per-chunk 145 `(nx, ny, nz)` normal triples.
        chunk_mccv: Optional per-chunk 145 `(B, G, R, A)` vertex colors.
        chunk_base_z: Optional per-chunk MCNK header base Z altitude (`0x70`).
        chunk_mcvt: Optional per-chunk 145 MCVT float height offsets.
        chunk_flags: Optional per-chunk MCNK header `flags` (`0x00`).
        chunk_holes_low_res: Optional per-chunk MCNK header 4x4 low-res hole bitmask (`0x3C`).
        chunk_holes_high_res: Optional per-chunk MCNK header 8x8 high-res hole bitmask (`0x14`).
        default_normal: Default normal applied to every vertex when not overridden.
        default_base_z: Default MCNK header base Z altitude when not overridden.

    Returns:
        Raw root `.adt` bytes."""
    normals_map = chunk_normals or {}
    mccv_map = chunk_mccv or {}
    base_z_map = chunk_base_z or {}
    mcvt_map = chunk_mcvt or {}
    flags_map = chunk_flags or {}
    holes_lo_map = chunk_holes_low_res or {}
    holes_hi_map = chunk_holes_high_res or {}
    parts = []
    for idx in range(CHUNK_COUNT):
        header = bytearray(128)
        struct.pack_into("<I", header, 0x00, flags_map.get(idx, 0))
        struct.pack_into("<Q", header, 0x14, holes_hi_map.get(idx, 0))
        struct.pack_into("<H", header, 0x3C, holes_lo_map.get(idx, 0))
        struct.pack_into("<f", header, 0x70, base_z_map.get(idx, default_base_z))
        mcvt_vals = mcvt_map.get(idx, [0.0] * 145)
        mcvt_payload = struct.pack("<145f", *mcvt_vals)
        normals = normals_map.get(idx, [default_normal] * 145)
        mcnr_payload = b"".join(struct.pack("<3b", *n) for n in normals) + bytes(13)
        subchunks = wdt_chunk("MCVT", mcvt_payload) + wdt_chunk("MCNR", mcnr_payload)
        if idx in mccv_map:
            mccv_payload = b"".join(struct.pack("<4B", *c) for c in mccv_map[idx])
            subchunks += wdt_chunk("MCCV", mccv_payload)
        parts.append(wdt_chunk("MCNK", bytes(header) + subchunks))
    return b"".join(parts)


def test_parse_tex0_adt_decodes_uncompressed_and_rle_mcal_layers() -> None:
    alpha_raw = bytes([255] * 2048 + [0] * 2048)
    alpha_rle_plain = bytes([128 if i % 2 == 0 else 64 for i in range(64)] * 64)
    alpha_rle = _rle_encode_4096(alpha_rle_plain)

    # Chunk 0 uses uncompressed 8-bit alpha (0x100) for layer 1 and RLE alpha (0x300) for layer 2.
    layers_0 = [
        (0, 0x0, 0, 0),
        (1, 0x100, 0, 0),
        (2, 0x300, ALPHA_BYTES, 0),
    ]
    tex0_bytes = _tex0_adt([10, 20, 30], {0: (layers_0, alpha_raw + alpha_rle)})

    assert extract_mdid(tex0_bytes) == [10, 20, 30]
    parsed = parse_tex0_adt(tex0_bytes)

    assert parsed.mdid == [10, 20, 30]
    assert len(parsed.chunks) == CHUNK_COUNT
    assert len(parsed.chunks[0]) == 3

    np.testing.assert_allclose(parsed.chunks[0][0].alpha, 1.0)
    np.testing.assert_allclose(parsed.chunks[0][1].alpha[:32, :], 1.0, atol=1e-5)
    np.testing.assert_allclose(parsed.chunks[0][1].alpha[32:, :], 0.0, atol=1e-5)

    expected_rle = np.frombuffer(alpha_rle_plain, dtype=np.uint8).reshape((CHUNK_PX, CHUNK_PX)) / 255.0
    np.testing.assert_allclose(parsed.chunks[0][2].alpha, expected_rle, atol=1e-5)


def test_parse_tex0_adt_rejects_incomplete_chunk_count() -> None:
    incomplete = wdt_chunk("MDID", struct.pack("<I", 10)) + wdt_chunk("MCNK", b"")

    with pytest.raises(FormatError, match="expected 256"):
        parse_tex0_adt(incomplete)


def test_parse_root_shading_handles_mcnr_sun_direction_and_mccv_tint() -> None:
    # Chunk 0: NW-facing slope (+North, +West, +Up); Chunk 1: SE-facing slope (-North, -West, +Up);
    # Chunk 2: zero normals (must not produce NaNs) + red MCCV tint (B=0, G=0, R=254 -> ~2.0).
    root_bytes = _root_adt(
        chunk_normals={
            0: [(60, 60, 90)] * 145,
            1: [(-60, -60, 90)] * 145,
            2: [(0, 0, 0)] * 145,
        },
        chunk_mccv={
            0: [(127, 127, 127, 255)] * 145,
            2: [(0, 0, 254, 255)] * 145,
        },
    )

    shadings = parse_root_shading(root_bytes)

    assert len(shadings) == CHUNK_COUNT
    assert float(shadings[0].directional.mean()) > float(shadings[1].directional.mean())
    assert np.all(np.isfinite(shadings[2].directional))
    np.testing.assert_allclose(shadings[0].vertex_color, 1.0, atol=1e-5)
    np.testing.assert_allclose(shadings[2].vertex_color[..., 0], 2.0, atol=1e-5)
    np.testing.assert_allclose(shadings[2].vertex_color[..., 1:], 0.0, atol=1e-5)


def test_bake_hd_adt_produces_1024_rgb_ignoring_specular_alpha() -> None:
    # Base texture is green (0, 200, 0) with low specular alpha=10; overlay in chunk 0 is pure blue (0, 0, 200).
    textures = {
        100: _solid_blp((0, 200, 0), alpha=10),
        200: _solid_blp((0, 0, 200), alpha=5),
    }
    full_alpha = bytes([255] * ALPHA_BYTES)
    tex0_bytes = _tex0_adt(
        [100, 200],
        chunk_layers={0: ([(0, 0, 0, 0), (1, 0x100, 0, 0)], full_alpha)},
    )
    root_bytes = _root_adt(default_normal=(0, 0, 127))

    baked = bake_hd_adt(tex0_bytes, root_bytes, textures)
    image = baked.image

    assert image.mode == "RGB"
    assert image.size == (HD_ADT_SIZE, HD_ADT_SIZE)
    assert baked.mccv_luminance.shape == (HD_ADT_SIZE, HD_ADT_SIZE)
    assert baked.mccv_luminance.dtype == np.float32
    np.testing.assert_allclose(baked.mccv_luminance, 1.0, atol=1e-5)
    arr = np.asarray(image)
    assert np.all(np.isfinite(arr))
    # Chunk (0, 0) is blue-shaded; chunk (1, 0) is green-shaded.
    c0 = arr[32, 32]
    c1 = arr[32, 96]
    assert c0[2] > 150 and c0[1] < 10
    assert c1[1] > 150 and c1[2] < 10


def test_encode_hd_adt_writes_four_z8_tiles_with_water_transparency(tmp_path: Path) -> None:
    assert MAX_ZOOM == 8
    textures = {100: _solid_blp((40, 180, 60), alpha=0)}
    tex0_bytes = _tex0_adt([100])
    root_bytes = _root_adt()

    # Make the north-west quadrant (cells x < 64, y < 64) transparent ocean (1250); keep the rest land.
    liquid_cells = [NO_LIQUID] * (CELLS_PER_SIDE * CELLS_PER_SIDE)
    for y in range(64):
        for x in range(64):
            liquid_cells[y * CELLS_PER_SIDE + x] = 1250

    world_x, world_y = 10, 20
    destinations = {
        (dx, dy): str(tile_file(tmp_path, MAX_ZOOM, world_x * 2 + dx, world_y * 2 + dy))
        for dy in (0, 1)
        for dx in (0, 1)
    }

    encode_hd_adt(tex0_bytes, root_bytes, textures, None, destinations, liquid_cells)

    for (dx, dy), path_str in destinations.items():
        path = Path(path_str)
        assert path.is_file()
        assert path.relative_to(tmp_path).parts == ("world", "8", str(world_x * 2 + dx), f"{world_y * 2 + dy}.webp")
        with Image.open(path) as tile:
            assert tile.format == "WEBP"
            assert tile.size == (TILE_SIZE, TILE_SIZE)
            rgba = tile.convert("RGBA")
            center_alpha = rgba.getpixel((TILE_SIZE // 2, TILE_SIZE // 2))[3]
            if (dx, dy) == (0, 0):
                assert center_alpha <= 5
            else:
                assert center_alpha >= 250


def test_encode_hd_adt_masks_terrain_below_min_terrain_z(tmp_path: Path) -> None:
    textures = {100: _solid_blp((120, 160, 80), alpha=255)}
    tex0_bytes = _tex0_adt([100])
    # North half (chunks 0..127, y < 512): base_z=650 + 25 = 675 yd (>= 200.0).
    # South half (chunks 128..255, y >= 512): base_z=50 + 10 = 60 yd (< 200.0).
    chunk_base_z = {idx: (650.0 if idx < 128 else 50.0) for idx in range(CHUNK_COUNT)}
    chunk_mcvt = {idx: ([25.0] * 145 if idx < 128 else [10.0] * 145) for idx in range(CHUNK_COUNT)}
    root_bytes = _root_adt(chunk_base_z=chunk_base_z, chunk_mcvt=chunk_mcvt)

    heights = parse_root_heights(root_bytes)
    assert heights.shape == (HD_ADT_SIZE, HD_ADT_SIZE)
    assert heights.dtype == np.float32
    np.testing.assert_allclose(heights[:512, :], 675.0, atol=1e-4)
    np.testing.assert_allclose(heights[512:, :], 60.0, atol=1e-4)

    destinations = {(dx, dy): str(tmp_path / f"z_{dx}_{dy}.webp") for dy in (0, 1) for dx in (0, 1)}
    encode_hd_adt(tex0_bytes, root_bytes, textures, None, destinations, min_terrain_z=200.0)

    for (dx, dy), path_str in destinations.items():
        with Image.open(path_str) as tile:
            rgba = tile.convert("RGBA")
            center_alpha = rgba.getpixel((TILE_SIZE // 2, TILE_SIZE // 2))[3]
            if dy == 0:
                assert center_alpha >= 250
            else:
                assert center_alpha <= 5


def test_encode_hd_adt_falls_back_to_minimap_when_tex0_missing_or_corrupt(tmp_path: Path) -> None:
    fallback_blp = _solid_blp((200, 100, 50), size=64, alpha=255)
    destinations = {(dx, dy): str(tmp_path / f"q_{dx}_{dy}.webp") for dy in (0, 1) for dx in (0, 1)}

    encode_hd_adt(b"BAD_TEX0", None, {}, fallback_blp, destinations, None)

    for path_str in destinations.values():
        with Image.open(path_str) as tile:
            assert tile.size == (TILE_SIZE, TILE_SIZE)
            rgba = tile.convert("RGBA")
            r, g, b, a = rgba.getpixel((TILE_SIZE // 2, TILE_SIZE // 2))
            assert abs(r - 200) <= 8
            assert abs(g - 100) <= 8
            assert abs(b - 50) <= 8
            assert a == 255


def test_terrain_write_base_tiles_caches_blps_and_builds_z8_to_z0(tmp_path: Path) -> None:
    from concurrent.futures import Executor, Future
    from typing import Any

    class _InlinePool(Executor):
        """In-process executor for testing `_write_base_tiles` without spawning worker processes."""

        def submit(self, fn: Any, /, *args: Any, **kwargs: Any) -> Future[Any]:
            """Execute `fn(*args, **kwargs)` immediately and return a completed `Future`.

            Args:
                fn: Callable to execute.
                *args: Positional arguments.
                **kwargs: Keyword arguments.

            Returns:
                Completed `Future` holding the result or exception."""
            fut: Future[Any] = Future()
            try:
                fut.set_result(fn(*args, **kwargs))
            except BaseException as exc:
                fut.set_exception(exc)
            return fut

    tex0_bytes = _tex0_adt([5001])
    root_bytes = _root_adt()
    diffuse_blp = _solid_blp((60, 170, 90), alpha=12)
    minimap_blp = _solid_blp((10, 10, 10), alpha=255)

    ekey_minimap = b"\x01" * 16
    ekey_diffuse = b"\x02" * 16
    root_fdid, tex0_fdid, minimap_fdid = 3001, 3002, 3003

    class _FakeStorage:
        """Minimal stub of `CascStorage` tracking local BLP resolution calls."""

        def __init__(self) -> None:
            """Initialize call counters."""
            self.locate_calls: list[list[int]] = []
            self.read_ekey_calls: list[bytes] = []

        def read_fdid(self, fdid: int) -> bytes:
            """Return synthetic root or `_tex0.adt` bytes by FileDataID.

            Args:
                fdid: Requested FileDataID.

            Returns:
                Synthetic ADT bytes."""
            if fdid == root_fdid:
                return root_bytes
            if fdid == tex0_fdid:
                return tex0_bytes
            raise KeyError(fdid)

        def locate_local_fdids(self, fdids: Any) -> dict[int, bytes]:
            """Record queried FileDataIDs and return the synthetic diffuse EKey.

            Args:
                fdids: Requested texture FileDataIDs.

            Returns:
                Mapping from FileDataID to EKey."""
            items = list(fdids)
            self.locate_calls.append(items)
            return {fdid: ekey_diffuse for fdid in items if fdid == 5001}

        def read_ekey(self, ekey: bytes) -> bytes:
            """Record EKey reads and return synthetic BLP bytes.

            Args:
                ekey: Requested encoding key.

            Returns:
                Synthetic BLP bytes."""
            self.read_ekey_calls.append(ekey)
            if ekey == ekey_minimap:
                return minimap_blp
            if ekey == ekey_diffuse:
                return diffuse_blp
            raise KeyError(ekey)

    storage = _FakeStorage()
    placement = placement_of(0)
    settings = Settings(
        wow_root=tmp_path,
        wow_product="wowf",
        tiles_dir=tmp_path / "tiles",
        cache_dir=tmp_path / "cache",
        database_url=None,
    )
    stats = TerrainStats()
    plans = [
        AdtPlan(x=32, y=48, minimap_fdid=minimap_fdid, root_fdid=root_fdid, tex0_fdid=tex0_fdid),
        AdtPlan(x=33, y=48, minimap_fdid=minimap_fdid, root_fdid=root_fdid, tex0_fdid=tex0_fdid),
    ]

    pool = _InlinePool()
    base = _write_base_tiles(
        pool,  # type: ignore[arg-type]
        storage=storage,  # type: ignore[arg-type]
        plans=plans,
        ekeys={minimap_fdid: ekey_minimap},
        settings=settings,
        placement=placement,
        window=2,
        stats=stats,
    )

    assert base == {(32, 48), (33, 48)}
    assert stats.tiles_written == 8
    # Diffuse BLP 5001 was resolved and read only once across both ADTs thanks to blp_cache.
    assert storage.locate_calls == [[5001]]
    assert storage.read_ekey_calls.count(ekey_diffuse) == 1

    touched = {
        (wx * 2 + dx, wy * 2 + dy)
        for x, y in base
        for wx, wy in (world_cell(placement, x, y),)
        for dy in (0, 1)
        for dx in (0, 1)
    }
    pyramid = build_pyramid(pool, tiles_dir=settings.tiles_dir, touched=touched, window=2)
    assert pyramid.failures == []
    assert set(pyramid.written_per_zoom) == set(range(MIN_ZOOM, MAX_ZOOM))
    assert tile_file(settings.tiles_dir, MIN_ZOOM, 0, 0).is_file()


def test_fade_void_mccv_fades_void_connected_rim_and_preserves_interior_pocket() -> None:
    arr = np.full((32, 32, 4), (120, 140, 100, 255), dtype=np.uint8)
    arr[:8, :, 3] = 0  # transparent void along the north edge

    lum = np.ones((32, 32), dtype=np.float32)
    lum[8:12, :] = 0.10  # below low=0.15, connected to void -> alpha 0
    lum[12:16, :] = 0.375  # midpoint of (0.15, 0.6), smoothstep == 0.5 -> alpha ~127
    lum[22:26, 10:22] = 0.05  # isolated interior dark pocket -> must stay opaque

    result = np.asarray(_fade_void_mccv(Image.fromarray(arr, mode="RGBA"), lum, 0.15, 0.6))

    assert np.all(result[:8, :, 3] == 0)
    assert np.all(result[8:12, :, 3] == 0)
    assert np.all((result[12:16, :, 3] >= 126) & (result[12:16, :, 3] <= 128))
    assert np.all(result[16:22, :, 3] == 255)
    assert np.all(result[22:26, 10:22, 3] == 255)


def test_fade_void_black_applies_soft_ramp_without_fading_interior_pocket() -> None:
    arr = np.full((32, 32, 4), (120, 140, 100, 255), dtype=np.uint8)
    arr[0, :, :3] = (2, 2, 2)  # outer border seed <= 4 -> alpha 0
    arr[1, :, :3] = (10, 10, 10)  # midpoint of (4, 16) -> smoothstep == 0.5 -> alpha ~127
    arr[2, :, :3] = (20, 20, 20)  # >= 16 -> alpha 255
    arr[16:20, 16:20, :3] = (1, 1, 1)  # isolated near-black interior pocket -> stays opaque

    result = np.asarray(_fade_void_black(Image.fromarray(arr, mode="RGBA")))

    assert np.all(result[0, :, 3] == 0)
    assert np.all((result[1, :, 3] >= 126) & (result[1, :, 3] <= 128))
    assert np.all(result[2, :, 3] == 255)
    assert np.all(result[16:20, 16:20, 3] == 255)


def test_bleed_edge_rgb_dilates_into_transparent_pixels_without_altering_alpha() -> None:
    arr = np.zeros((24, 24, 4), dtype=np.uint8)
    arr[:, :12] = (80, 160, 40, 255)

    bled = np.asarray(_bleed_edge_rgb(Image.fromarray(arr, mode="RGBA"), iterations=8))

    assert np.array_equal(bled[:, :12], arr[:, :12])
    assert np.all(bled[:, 12:, 3] == 0)
    assert np.all(bled[:, 12:20, :3] == np.array([80, 160, 40], dtype=np.uint8))
    assert np.all(bled[:, 20:, :3] == 0)


def test_encode_hd_adt_with_mccv_void_fade_end_to_end(tmp_path: Path) -> None:
    textures = {100: _solid_blp((180, 200, 160), alpha=255)}
    tex0_bytes = _tex0_adt([100])

    # Chunk layout (16 x 16 chunks of 64 px = 1024 x 1024):
    # - rows 0..3 (y < 256): low altitude (50 yd < 200) -> masked to alpha=0 by min_terrain_z
    # - rows 4..5 (256 <= y < 384): high altitude (300 yd) + dark MCCV (10/127 ~ 0.08) -> void-connected fade
    # - rows 12..13, cols 4..11 (768 <= y < 896, 256 <= x < 768): high altitude + dark MCCV -> isolated interior pocket
    chunk_base_z: dict[int, float] = {}
    chunk_mccv: dict[int, list[tuple[int, int, int, int]]] = {}
    for idx in range(CHUNK_COUNT):
        cy, cx = divmod(idx, 16)
        chunk_base_z[idx] = 50.0 if cy < 4 else 300.0
        if cy in (4, 5) or (cy in (12, 13) and 4 <= cx <= 11):
            chunk_mccv[idx] = [(10, 10, 10, 255)] * 145
        else:
            chunk_mccv[idx] = [(127, 127, 127, 255)] * 145

    root_bytes = _root_adt(chunk_base_z=chunk_base_z, chunk_mccv=chunk_mccv)
    destinations = {(dx, dy): str(tmp_path / f"mccv_{dx}_{dy}.webp") for dy in (0, 1) for dx in (0, 1)}

    encode_hd_adt(
        tex0_bytes,
        root_bytes,
        textures,
        None,
        destinations,
        min_terrain_z=200.0,
        mccv_void_fade=(0.15, 0.6),
    )

    with Image.open(destinations[(0, 0)]) as nw:
        nw_arr = np.asarray(nw.convert("RGBA"))
        # y=300 in global image -> y=300 in quadrant (0, 0): void-connected dark MCCV rim is faded out.
        assert nw_arr[300, 256, 3] <= 5
        # y=450 in global image -> bright land stays opaque.
        assert nw_arr[450, 256, 3] >= 250

    with Image.open(destinations[(0, 1)]) as sw:
        sw_arr = np.asarray(sw.convert("RGBA"))
        # (x=384, y=832) in global image -> (384, 320) in quadrant (0, 1): isolated interior dark MCCV stays opaque.
        assert sw_arr[320, 384, 3] >= 250


def test_parse_root_holes_supports_low_res_and_high_res() -> None:
    # Chunk 0 (x=0..63, y=0..63): low-res 4x4 holes at (row=0, col=0) and (row=1, col=2).
    # Chunk 1 (x=64..127, y=0..63): high-res 8x8 holes (flags & 0x10000) at (row=2, col=5); low-res bits ignored.
    root_bytes = _root_adt(
        chunk_flags={1: 0x10000},
        chunk_holes_low_res={0: (1 << 0) | (1 << (1 * 4 + 2)), 1: 0xFFFF},
        chunk_holes_high_res={1: 1 << (2 * 8 + 5)},
    )

    holes = parse_root_holes(root_bytes)

    assert holes.shape == (HD_ADT_SIZE, HD_ADT_SIZE)
    assert holes.dtype == np.bool_
    # Low-res chunk 0: 16x16 blocks
    assert holes[:16, :16].all()
    assert holes[16:32, 32:48].all()
    assert not holes[0:16, 16:64].any()
    # High-res chunk 1: 8x8 block at y=16..24, x=64+40..64+48, with low-res 0xFFFF ignored
    assert holes[16:24, 104:112].all()
    assert int(holes[0:64, 64:128].sum()) == 8 * 8


def test_encode_hd_adt_cuts_out_mcnk_holes(tmp_path: Path) -> None:
    textures = {100: _solid_blp((90, 160, 70), alpha=255)}
    tex0_bytes = _tex0_adt([100])
    # Chunk 0 (NW quadrant): low-res hole covering [0:16, 0:16].
    # Chunk 1 (NW quadrant): high-res hole covering [16:24, 104:112].
    root_bytes = _root_adt(
        chunk_flags={1: 0x10000},
        chunk_holes_low_res={0: 0x0001},
        chunk_holes_high_res={1: 1 << (2 * 8 + 5)},
    )
    destinations = {(dx, dy): str(tmp_path / f"holes_{dx}_{dy}.webp") for dy in (0, 1) for dx in (0, 1)}

    encode_hd_adt(tex0_bytes, root_bytes, textures, None, destinations)

    with Image.open(destinations[(0, 0)]) as nw:
        nw_arr = np.asarray(nw.convert("RGBA"))
        # Inside low-res & high-res holes -> transparent
        assert nw_arr[8, 8, 3] <= 5
        assert nw_arr[20, 108, 3] <= 5
        # Adjacent solid terrain -> opaque
        assert nw_arr[40, 40, 3] >= 250
        assert nw_arr[40, 108, 3] >= 250

    with Image.open(destinations[(1, 1)]) as se:
        se_arr = np.asarray(se.convert("RGBA"))
        assert se_arr[256, 256, 3] >= 250

