"""Unit tests for Terrain-RGB DEM baking (`dem.py`) and `dem` CLI subcommand (`cli.py`)."""

from __future__ import annotations

import struct
from collections.abc import Callable
from concurrent.futures import Executor, Future
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from builders import wdt_chunk
from PIL import Image

from wowmap_import.cli import build_parser
from wowmap_import.dem import (
    DEM_MAX_ZOOM,
    DEM_MIN_ZOOM,
    DEM_TILE_SIZE,
    TERRAIN_RGB_OFFSET,
    TERRAIN_RGB_SCALE,
    build_dem_pyramid,
    compose_dem_parent,
    decode_terrain_rgb,
    dem_tile_file,
    encode_dem_adt,
    encode_terrain_rgb,
)
from wowmap_import.hd_bake import CHUNK_COUNT


class InlineExecutor(Executor):
    """Runs submitted jobs synchronously in-process for deterministic pyramid tests."""

    def submit(self, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Future[Any]:
        """Execute `fn(*args, **kwargs)` immediately and return a resolved `Future`.

        Args:
            fn: Callable to execute.
            *args: Positional arguments forwarded to `fn`.
            **kwargs: Keyword arguments forwarded to `fn`.

        Returns:
            Completed `Future` holding the return value or raised exception.
        """
        future: Future[Any] = Future()
        try:
            future.set_result(fn(*args, **kwargs))
        except BaseException as exc:
            future.set_exception(exc)
        return future


def _synthetic_root_adt(
    *,
    chunk_base_z: dict[int, float] | None = None,
    chunk_mcvt: dict[int, list[float]] | None = None,
    chunk_flags: dict[int, int] | None = None,
    chunk_holes_low_res: dict[int, int] | None = None,
    chunk_holes_high_res: dict[int, int] | None = None,
    default_base_z: float = 0.0,
) -> bytes:
    """Build synthetic root `.adt` bytes with 256 `MCNK` chunks and `MCVT` height offsets.

    Args:
        chunk_base_z: Optional mapping from chunk index (`0..255`) to header `base_z` at `0x70`.
        chunk_mcvt: Optional mapping from chunk index (`0..255`) to 145 `MCVT` float32 offsets.
        chunk_flags: Optional mapping from chunk index (`0..255`) to header `flags` at `0x00`.
        chunk_holes_low_res: Optional mapping from chunk index (`0..255`) to 4x4 low-res hole bitmask at `0x3C`.
        chunk_holes_high_res: Optional mapping from chunk index (`0..255`) to 8x8 high-res hole bitmask at `0x14`.
        default_base_z: Default `base_z` altitude in yards when not overridden.

    Returns:
        Raw synthetic root `.adt` bytes.
    """
    base_z_map = chunk_base_z or {}
    mcvt_map = chunk_mcvt or {}
    flags_map = chunk_flags or {}
    holes_lo_map = chunk_holes_low_res or {}
    holes_hi_map = chunk_holes_high_res or {}
    parts: list[bytes] = []
    for idx in range(CHUNK_COUNT):
        header = bytearray(128)
        struct.pack_into("<I", header, 0x00, flags_map.get(idx, 0))
        struct.pack_into("<Q", header, 0x14, holes_hi_map.get(idx, 0))
        struct.pack_into("<H", header, 0x3C, holes_lo_map.get(idx, 0))
        struct.pack_into("<f", header, 0x70, base_z_map.get(idx, default_base_z))
        mcvt_vals = mcvt_map.get(idx, [0.0] * 145)
        mcvt_payload = struct.pack("<145f", *mcvt_vals)
        subchunks = wdt_chunk("MCVT", mcvt_payload)
        parts.append(wdt_chunk("MCNK", bytes(header) + subchunks))
    return b"".join(parts)


def _write_constant_dem_png(path: Path, height_yards: float) -> None:
    """Write a solid-elevation 512 x 512 Terrain-RGB PNG tile to disk.

    Args:
        path: Destination PNG path.
        height_yards: Constant terrain height in yards.
    """
    heights = np.full((DEM_TILE_SIZE, DEM_TILE_SIZE), np.float32(height_yards), dtype=np.float32)
    rgb = encode_terrain_rgb(heights)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgb, mode="RGB").save(path, format="PNG")


def test_dem_constants_and_tile_path(tmp_path: Path) -> None:
    assert (DEM_MIN_ZOOM, DEM_MAX_ZOOM, DEM_TILE_SIZE) == (0, 7, 512)
    assert (TERRAIN_RGB_OFFSET, TERRAIN_RGB_SCALE) == (-10000.0, 0.1)
    path = dem_tile_file(tmp_path, 7, 64, 42)
    assert path.relative_to(tmp_path).parts == ("dem", "7", "64", "42.png")


def test_terrain_rgb_round_trip_and_carry_boundaries() -> None:
    sea = encode_terrain_rgb(np.array([[0.0]], dtype=np.float32))
    assert tuple(int(c) for c in sea[0, 0]) == (1, 134, 160)
    assert float(decode_terrain_rgb(sea)[0, 0]) == pytest.approx(0.0, abs=1e-4)

    # Values straddling nibble (25.5 -> 25.6), G/B byte (35.1 -> 35.2), and R/G byte (-3446.5 -> -3446.4) carries,
    # alongside negative depths and high peaks.
    sample_heights = np.array(
        [
            [-5000.0, -3446.5, -3446.4, -123.4],
            [0.0, 25.5, 25.6, 35.1],
            [35.2, 512.7, 2450.3, 15000.0],
        ],
        dtype=np.float32,
    )
    encoded = encode_terrain_rgb(sample_heights)
    assert encoded.dtype == np.uint8
    assert encoded.shape == (3, 4, 3)

    # Explicit byte-carry checks
    assert tuple(int(c) for c in encoded[0, 1]) == (0, 255, 255)  # -3446.5
    assert tuple(int(c) for c in encoded[0, 2]) == (1, 0, 0)      # -3446.4
    assert tuple(int(c) for c in encoded[1, 1]) == (1, 135, 159)  # 25.5
    assert tuple(int(c) for c in encoded[1, 2]) == (1, 135, 160)  # 25.6
    assert tuple(int(c) for c in encoded[1, 3]) == (1, 135, 255)  # 35.1
    assert tuple(int(c) for c in encoded[2, 0]) == (1, 136, 0)    # 35.2

    decoded = decode_terrain_rgb(encoded)
    assert decoded.dtype == np.float32
    np.testing.assert_allclose(decoded, sample_heights, atol=0.055)


def test_terrain_rgb_clamps_out_of_range_and_rejects_bad_shape() -> None:
    extreme = np.array([[-20000.0, 2000000.0]], dtype=np.float32)
    encoded = encode_terrain_rgb(extreme)
    assert tuple(int(c) for c in encoded[0, 0]) == (0, 0, 0)
    assert tuple(int(c) for c in encoded[0, 1]) == (255, 255, 255)

    with pytest.raises(ValueError, match="trailing dimension 3"):
        decode_terrain_rgb(np.zeros((4, 4, 2), dtype=np.uint8))


def test_compose_dem_parent_is_carry_safe_and_defaults_missing_quadrants_to_sea_level(tmp_path: Path) -> None:
    # Child (0, 0) alternates 35.1 ((1, 135, 255)) and 35.3 ((1, 136, 1)) across columns.
    # Height-space 2x2 average is exactly 35.2 ((1, 136, 0)), whereas naive RGB averaging would yield ~48.0 ((1, 136, 128)).
    child_00_path = tmp_path / "c00.png"
    heights_00 = np.empty((DEM_TILE_SIZE, DEM_TILE_SIZE), dtype=np.float32)
    heights_00[:, 0::2] = np.float32(35.1)
    heights_00[:, 1::2] = np.float32(35.3)
    Image.fromarray(encode_terrain_rgb(heights_00), mode="RGB").save(child_00_path, format="PNG")

    # Child (1, 1) holds a uniform R/G carry pair: -3446.5 ((0, 255, 255)) and -3446.3 ((1, 0, 1)) -> -3446.4 ((1, 0, 0)).
    child_11_path = tmp_path / "c11.png"
    heights_11 = np.empty((DEM_TILE_SIZE, DEM_TILE_SIZE), dtype=np.float32)
    heights_11[0::2, :] = np.float32(-3446.5)
    heights_11[1::2, :] = np.float32(-3446.3)
    Image.fromarray(encode_terrain_rgb(heights_11), mode="RGB").save(child_11_path, format="PNG")

    parent_path = tmp_path / "parent.png"
    compose_dem_parent([(0, 0, str(child_00_path)), (1, 1, str(child_11_path))], str(parent_path))

    assert parent_path.is_file()
    assert not parent_path.with_name("parent.png.part").exists()

    with Image.open(parent_path) as parent_img:
        assert parent_img.format == "PNG"
        assert parent_img.mode == "RGB"
        assert parent_img.size == (DEM_TILE_SIZE, DEM_TILE_SIZE)
        parent_rgb = np.asarray(parent_img, dtype=np.uint8)

    decoded = decode_terrain_rgb(parent_rgb)
    # Top-left quadrant: exact 35.2 yards (carry-safe)
    assert tuple(int(c) for c in parent_rgb[0, 0]) == (1, 136, 0)
    np.testing.assert_allclose(decoded[:256, :256], 35.2, atol=0.055)
    # Top-right and bottom-left quadrants: missing children default to 0.0 yards sea level
    np.testing.assert_allclose(decoded[:256, 256:], 0.0, atol=0.01)
    np.testing.assert_allclose(decoded[256:, :256], 0.0, atol=0.01)
    # Bottom-right quadrant: exact -3446.4 yards (R/G byte carry-safe)
    assert tuple(int(c) for c in parent_rgb[256, 256]) == (1, 0, 0)
    np.testing.assert_allclose(decoded[256:, 256:], -3446.4, atol=0.055)


def test_encode_dem_adt_produces_lossless_512_png_and_clamps_seabed_to_sea_level(tmp_path: Path) -> None:
    chunk_base = {0: 100.0, 255: -45.5}
    chunk_mcvt = {0: [12.5] * 145, 1: [-25.0] * 145}
    root_bytes = _synthetic_root_adt(chunk_base_z=chunk_base, chunk_mcvt=chunk_mcvt, default_base_z=10.0)
    destination = dem_tile_file(tmp_path, DEM_MAX_ZOOM, 80, 40)

    encode_dem_adt(root_bytes, str(destination))

    assert destination.is_file()
    assert not destination.with_name(destination.name + ".part").exists()

    with Image.open(destination) as img:
        assert img.format == "PNG"
        assert img.mode == "RGB"
        assert img.size == (DEM_TILE_SIZE, DEM_TILE_SIZE)
        decoded = decode_terrain_rgb(np.asarray(img, dtype=np.uint8))

    # Each MCNK chunk is 64x64 in the 1024x1024 grid -> 32x32 in the 512x512 DEM tile.
    # Positive terrain peaks are preserved, while sub-sea-level heights (< 0.0) clamp to 0.0 yards.
    np.testing.assert_allclose(decoded[:32, :32], 112.5, atol=0.055)
    np.testing.assert_allclose(decoded[:32, 32:64], 0.0, atol=0.01)
    np.testing.assert_allclose(decoded[480:, 480:], 0.0, atol=0.01)
    np.testing.assert_allclose(decoded[:32, 64:96], 10.0, atol=0.055)


def test_encode_dem_adt_rebases_heights_with_min_terrain_z(tmp_path: Path) -> None:
    chunk_base = {0: 350.0, 1: 200.0, 2: 120.0}
    root_bytes = _synthetic_root_adt(chunk_base_z=chunk_base, default_base_z=200.0)
    destination = dem_tile_file(tmp_path, DEM_MAX_ZOOM, 81, 41)

    encode_dem_adt(root_bytes, str(destination), min_terrain_z=200.0)

    with Image.open(destination) as img:
        decoded = decode_terrain_rgb(np.asarray(img, dtype=np.uint8))

    np.testing.assert_allclose(decoded[:32, :32], 150.0, atol=0.055)
    np.testing.assert_allclose(decoded[:32, 32:64], 0.0, atol=0.01)
    np.testing.assert_allclose(decoded[:32, 64:96], 0.0, atol=0.01)


def test_encode_dem_adt_drops_mcnk_holes_to_sea_level(tmp_path: Path) -> None:
    # Chunk 0: low-res 4x4 hole at (row=0, col=0) -> 16x16 in 1024px -> 8x8 in 512px DEM.
    # Chunk 1: high-res 8x8 hole (flags & 0x10000) at (row=2, col=3) -> [16:24, 88:96] in 1024px -> [8:12, 44:48] in DEM.
    root_bytes = _synthetic_root_adt(
        chunk_flags={1: 0x10000},
        chunk_holes_low_res={0: 0x0001},
        chunk_holes_high_res={1: 1 << (2 * 8 + 3)},
        default_base_z=250.0,
    )
    destination = dem_tile_file(tmp_path, DEM_MAX_ZOOM, 82, 42)

    encode_dem_adt(root_bytes, str(destination))

    with Image.open(destination) as img:
        decoded = decode_terrain_rgb(np.asarray(img, dtype=np.uint8))

    np.testing.assert_allclose(decoded[:8, :8], 0.0, atol=0.01)
    np.testing.assert_allclose(decoded[16:32, 16:32], 250.0, atol=0.055)
    np.testing.assert_allclose(decoded[8:12, 44:48], 0.0, atol=0.01)
    np.testing.assert_allclose(decoded[16:32, 32:44], 250.0, atol=0.055)


def test_build_dem_pyramid_merges_z7_to_z0_and_preserves_untouched_siblings(tmp_path: Path) -> None:
    # Touched z7 tiles under parent (30, 30): (60, 60)=100.0 and (61, 60)=200.0.
    _write_constant_dem_png(dem_tile_file(tmp_path, 7, 60, 60), 100.0)
    _write_constant_dem_png(dem_tile_file(tmp_path, 7, 61, 60), 200.0)
    # Pre-existing sibling z7 tile in a different branch (untouched by this run).
    _write_constant_dem_png(dem_tile_file(tmp_path, 7, 10, 10), 500.0)

    counts = build_dem_pyramid(tmp_path, [(60, 60), (61, 60)], InlineExecutor())

    assert counts == {6: 1, 5: 1, 4: 1, 3: 1, 2: 1, 1: 1, 0: 1}
    assert not dem_tile_file(tmp_path, 6, 5, 5).exists()

    z6_path = dem_tile_file(tmp_path, 6, 30, 30)
    assert z6_path.is_file()
    with Image.open(z6_path) as z6_img:
        z6_heights = decode_terrain_rgb(np.asarray(z6_img, dtype=np.uint8))
    np.testing.assert_allclose(z6_heights[:256, :256], 100.0, atol=0.055)
    np.testing.assert_allclose(z6_heights[:256, 256:], 200.0, atol=0.055)
    np.testing.assert_allclose(z6_heights[256:, :], 0.0, atol=0.01)

    z0_path = dem_tile_file(tmp_path, 0, 0, 0)
    assert z0_path.is_file()
    with Image.open(z0_path) as z0_img:
        assert z0_img.size == (DEM_TILE_SIZE, DEM_TILE_SIZE)


def test_cli_dem_subcommand_parsing() -> None:
    parser = build_parser()

    args_single = parser.parse_args(["dem", "--map-id", "0"])
    assert args_single.command == "dem"
    assert args_single.map_id == 0
    assert args_single.all is False
    assert args_single.no_db is False

    args_all = parser.parse_args(["dem", "--all", "--no-db"])
    assert args_all.command == "dem"
    assert args_all.all is True
    assert args_all.map_id is None
    assert args_all.no_db is True

    with pytest.raises(SystemExit):
        parser.parse_args(["dem"])
    with pytest.raises(SystemExit):
        parser.parse_args(["dem", "--all", "--map-id", "0"])
