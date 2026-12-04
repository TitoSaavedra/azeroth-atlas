"""Liquid cells to tile transparency: which liquid types become transparent, the feathered edge, and the cell counts.
Synthetic cell maps and in-memory images only.
"""

from __future__ import annotations

from array import array

from pathlib import Path

import pytest
from PIL import Image

from wowmap_import.liquid import (
    DEEP_WATER_DEPTH,
    LAKE_LIQUID_TYPES,
    LIQUID_CODE_LAKE,
    LIQUID_CODE_MAGMA,
    LIQUID_CODE_OCEAN,
    LIQUID_CODE_RIVER,
    LIQUID_CODE_SLIME,
    LIQUID_CODE_SWAMP,
    LIQUID_CODE_TAR,
    LIQUID_MAP_CELL_PX,
    MAGMA_LIQUID_TYPES,
    OCEAN_LIQUID_TYPE,
    OCEAN_LIQUID_TYPES,
    RIVER_LIQUID_TYPES,
    SHALLOW_WATER_MIN_MASK,
    SLIME_LIQUID_TYPES,
    SWAMP_LIQUID_TYPES,
    TAR_LIQUID_TYPES,
    TRANSPARENT_LIQUID_TYPES,
    WATER_LIQUID_TYPES,
    apply_water_transparency,
    build_map_liquid_rgb_patches,
    clean_ocean_border_strips,
    is_transparent_liquid,
    liquid_category_code,
    liquid_category_patch,
    liquid_cell_count,
    update_world_liquid_map,
    water_cell_count,
    water_mask,
)
from wowmap_import.world import Footprint, Placement
from wowread.adt import CELLS_PER_SIDE, CHUNKS_PER_SIDE, NO_LIQUID, ChunkLiquid

CELLS = CELLS_PER_SIDE * CELLS_PER_SIDE


def cells_with(fill: dict[tuple[int, int], int]) -> array:
    """Build a cell map with the given cells set and every other cell empty.

    Args:
        fill: Map of (column, row) to the liquid value to store there.

    Returns:
        The 128 x 128 cell map as bytes."""
    data = array("H", [NO_LIQUID]) * CELLS
    for (x, y), value in fill.items():
        data[y * CELLS_PER_SIDE + x] = value
    return data


def test_verified_liquids_are_transparent_and_unknown_stays_opaque() -> None:
    assert WATER_LIQUID_TYPES <= TRANSPARENT_LIQUID_TYPES
    assert SWAMP_LIQUID_TYPES <= TRANSPARENT_LIQUID_TYPES
    assert MAGMA_LIQUID_TYPES <= TRANSPARENT_LIQUID_TYPES
    assert SLIME_LIQUID_TYPES <= TRANSPARENT_LIQUID_TYPES
    assert TAR_LIQUID_TYPES <= TRANSPARENT_LIQUID_TYPES
    assert 9999 not in TRANSPARENT_LIQUID_TYPES
    assert NO_LIQUID not in TRANSPARENT_LIQUID_TYPES

    cells = cells_with(
        {(0, 0): 1250, (1, 0): 1325, (2, 0): 7, (3, 0): 1268, (4, 0): 1284, (5, 0): 1338, (6, 0): 9999}
    )

    assert water_cell_count(cells) == 6
    assert liquid_cell_count(cells) == 7


def test_an_empty_cell_is_never_transparent_water() -> None:
    assert water_cell_count(array("H", [NO_LIQUID]) * CELLS) == 0


def test_the_water_mask_is_solid_inside_a_water_block_and_empty_outside() -> None:
    # Cells 10..19 on both axes are water: pixels 40..79 of a 128 px-per-512 px map (4 px per cell) are in the block.
    cells = cells_with({(x, y): 1250 for x in range(10, 20) for y in range(10, 20)})

    mask = water_mask(cells, 512)

    assert mask.mode == "L"
    assert mask.size == (512, 512)
    assert mask.getpixel((60, 60)) > 240  # deep inside the block
    assert mask.getpixel((5, 5)) == 0  # far from it
    assert mask.getpixel((500, 500)) == 0


def test_the_edge_of_the_water_is_feathered_not_stepped() -> None:
    cells = cells_with({(x, y): 1250 for x in range(10, 20) for y in range(10, 20)})

    mask = water_mask(cells, 512)

    edge = mask.getpixel((40, 60))  # the first pixel column of the block
    assert 20 < edge < 235, edge


def test_magma_makes_the_tile_transparent_while_unknown_liquid_stays_opaque() -> None:
    magma_cells = cells_with({(x, y): 7 for x in range(0, 128) for y in range(0, 128)})
    unknown_cells = cells_with({(x, y): 9999 for x in range(0, 128) for y in range(0, 128)})

    assert water_mask(magma_cells, 512).getextrema() == (255, 255)
    assert water_mask(unknown_cells, 512).getextrema() == (0, 0)


def test_apply_water_transparency_keeps_land_opaque_and_water_see_through() -> None:
    land = Image.new("RGB", (512, 512), (90, 120, 60))
    cells = cells_with({(x, y): 1250 for x in range(64, 128) for y in range(0, 64)})  # the north-east quarter

    rgba = apply_water_transparency(land, cells)

    assert rgba.mode == "RGBA"
    assert rgba.getpixel((400, 50))[3] < 20  # water: almost transparent
    assert rgba.getpixel((50, 400))[3] == 255  # land: opaque
    assert rgba.getpixel((50, 400))[:3] == (90, 120, 60)  # the colours are the minimap's


def test_a_cell_map_of_the_wrong_length_is_refused() -> None:
    with pytest.raises(ValueError, match="cells"):
        water_mask(array("H", [0] * 10), 512)
    with pytest.raises(ValueError, match="cells"):
        clean_ocean_border_strips(array("H", [0] * 10))


def test_tar_pits_and_sandy_muddy_water_types_are_transparent_and_unknown_is_opaque() -> None:
    """Verify LiquidType.db2 classification: all verified types are transparent while unknown ids stay opaque."""
    assert 1284 in TAR_LIQUID_TYPES
    assert is_transparent_liquid(1284)
    for water_id in (1338, 1339, 1340):
        assert is_transparent_liquid(water_id)
    assert not is_transparent_liquid(9999)


def test_clean_ocean_border_strips_removes_north_east_l_seam() -> None:
    """Reproduce kalimdor_47_20 (X: 49..52, Y: 52..53): a north+east NO_LIQUID L-strip becomes 100% ocean."""
    cells = array("H", [OCEAN_LIQUID_TYPE]) * CELLS
    for row in range(8):
        for col in range(CELLS_PER_SIDE):
            cells[row * CELLS_PER_SIDE + col] = NO_LIQUID
    for row in range(CELLS_PER_SIDE):
        for col in range(120, CELLS_PER_SIDE):
            cells[row * CELLS_PER_SIDE + col] = NO_LIQUID

    cleaned = clean_ocean_border_strips(cells)

    assert all(cell == OCEAN_LIQUID_TYPE for cell in cleaned)
    assert water_mask(cells, 512).getextrema() == (255, 255)


def test_clean_ocean_border_strips_preserves_interior_land_and_small_border_islets() -> None:
    """Leave ADTs untouched when interior has land or when a border islet covers < 75% of its strip."""
    # Case 1: Interior has a single non-transparent land cell, even with full NO_LIQUID border strips.
    with_interior_land = array("H", [OCEAN_LIQUID_TYPE]) * CELLS
    for row in range(8):
        for col in range(CELLS_PER_SIDE):
            with_interior_land[row * CELLS_PER_SIDE + col] = NO_LIQUID
    with_interior_land[64 * CELLS_PER_SIDE + 64] = NO_LIQUID

    assert clean_ocean_border_strips(with_interior_land) == list(with_interior_land)

    # Case 2: Pure ocean interior, but a small 8x16 islet on the north border (< 75% of the 1024-cell strip).
    with_border_islet = array("H", [OCEAN_LIQUID_TYPE]) * CELLS
    for row in range(8):
        for col in range(20, 36):
            with_border_islet[row * CELLS_PER_SIDE + col] = NO_LIQUID

    assert clean_ocean_border_strips(with_border_islet) == list(with_border_islet)
    assert water_mask(with_border_islet, 512).getpixel((28 * 4, 4 * 4)) == 0


def test_liquid_category_code_maps_every_category_and_rejects_empty_or_unknown() -> None:
    for liquid_id in OCEAN_LIQUID_TYPES:
        assert liquid_category_code(liquid_id) == LIQUID_CODE_OCEAN
    for liquid_id in LAKE_LIQUID_TYPES:
        assert liquid_category_code(liquid_id) == LIQUID_CODE_LAKE
    for liquid_id in RIVER_LIQUID_TYPES:
        assert liquid_category_code(liquid_id) == LIQUID_CODE_RIVER
    for liquid_id in SWAMP_LIQUID_TYPES:
        assert liquid_category_code(liquid_id) == LIQUID_CODE_SWAMP
    for liquid_id in MAGMA_LIQUID_TYPES:
        assert liquid_category_code(liquid_id) == LIQUID_CODE_MAGMA
    for liquid_id in SLIME_LIQUID_TYPES:
        assert liquid_category_code(liquid_id) == LIQUID_CODE_SLIME
    for liquid_id in TAR_LIQUID_TYPES:
        assert liquid_category_code(liquid_id) == LIQUID_CODE_TAR

    assert liquid_category_code(NO_LIQUID) is None
    assert liquid_category_code(9999) is None


def test_liquid_category_patch_preserves_special_liquids_over_ocean_and_empty() -> None:
    # Block (0, 0): 63 ocean cells + 1 tar cell -> tar must win
    # Block (1, 0): 1 magma cell + 63 empty cells -> magma must win
    # Block (2, 0): 2 slime cells + 62 ocean cells -> slime must win
    # Block (3, 0): 1 swamp cell + 63 ocean cells -> swamp must win
    # Block (4, 0): 5 magma cells + 2 swamp cells -> most frequent special (magma) must win
    # Block (5, 0): 64 ocean cells -> ocean (0)
    fill: dict[tuple[int, int], int] = {
        **{(x, y): 1250 for x in range(0, 8) for y in range(0, 8)},
        (0, 0): 1284,  # tar
        (8, 0): 7,  # magma in block (1, 0)
        **{(x, y): 1250 for x in range(16, 24) for y in range(0, 8)},
        (16, 0): 1268,  # slime in block (2, 0)
        (17, 0): 1345,
        **{(x, y): 1250 for x in range(24, 32) for y in range(0, 8)},
        (24, 0): 1297,  # swamp in block (3, 0)
        (32, 0): 7,
        (33, 0): 7,
        (34, 0): 7,
        (35, 0): 7,
        (36, 0): 1267,
        (37, 0): 1338,
        (38, 0): 1339,
        **{(x, y): 1250 for x in range(40, 48) for y in range(0, 8)},
    }
    patch = liquid_category_patch(cells_with(fill))

    assert patch.mode == "L"
    assert patch.size == (LIQUID_MAP_CELL_PX, LIQUID_MAP_CELL_PX)
    assert patch.getpixel((0, 0)) == LIQUID_CODE_TAR
    assert patch.getpixel((1, 0)) == LIQUID_CODE_MAGMA
    assert patch.getpixel((2, 0)) == LIQUID_CODE_SLIME
    assert patch.getpixel((3, 0)) == LIQUID_CODE_SWAMP
    assert patch.getpixel((4, 0)) == LIQUID_CODE_MAGMA
    assert patch.getpixel((5, 0)) == LIQUID_CODE_OCEAN
    assert patch.getpixel((15, 15)) == LIQUID_CODE_OCEAN


def test_liquid_category_patch_validates_inputs() -> None:
    with pytest.raises(ValueError, match="cells"):
        liquid_category_patch(array("H", [0] * 10))
    with pytest.raises(ValueError, match="patch_px"):
        liquid_category_patch(array("H", [NO_LIQUID]) * CELLS, patch_px=0)
    with pytest.raises(ValueError, match="patch_px"):
        liquid_category_patch(array("H", [NO_LIQUID]) * CELLS, patch_px=12)


def test_build_map_liquid_rgb_patches_keeps_flat_lake_still_and_ocean_neutral() -> None:
    placement = Placement(map_id=0, world_x=10, world_y=20, footprint=Footprint(0, 1, 0, 0))
    lake_chunks: list[ChunkLiquid | None] = [None] * (CHUNKS_PER_SIDE * CHUNKS_PER_SIDE)
    for cy in range(2, 6):
        for cx in range(2, 6):
            lake_chunks[cy * CHUNKS_PER_SIDE + cx] = ChunkLiquid(1240, 10.0, 0.0, 0.0)
    ocean_chunks: list[ChunkLiquid | None] = [ChunkLiquid(1250, 0.0, 0.0, 0.0)] * (CHUNKS_PER_SIDE * CHUNKS_PER_SIDE)

    patches = build_map_liquid_rgb_patches({(0, 0): lake_chunks, (1, 0): ocean_chunks}, placement)

    assert set(patches) == {(10, 20), (11, 20)}
    lake_patch = patches[(10, 20)]
    ocean_patch = patches[(11, 20)]
    assert lake_patch.mode == "RGB"
    assert lake_patch.size == (16, 16)
    assert lake_patch.getpixel((3, 3)) == (LIQUID_CODE_LAKE, 128, 128)
    assert lake_patch.getpixel((0, 0)) == (LIQUID_CODE_OCEAN, 128, 128)
    assert ocean_patch.getpixel((8, 8)) == (LIQUID_CODE_OCEAN, 128, 128)


def test_build_map_liquid_rgb_patches_detects_downhill_river_flow_across_types_and_flat_1288() -> None:
    placement = Placement(map_id=1, world_x=4, world_y=32, footprint=Footprint(0, 0, 0, 0))
    chunks: list[ChunkLiquid | None] = [None] * (CHUNKS_PER_SIDE * CHUNKS_PER_SIDE)

    # 1) Southfury/Elwynn-style sloped river using 1240/1319 descending South-West from (10, 2) to (7, 5).
    #    Each step drops 2.0 yards toward (-1, +1), so G < 128 (West) and B > 128 (South).
    for step, (cx, cy) in enumerate([(10, 2), (9, 3), (8, 4), (7, 5)]):
        lt = 1319 if step < 2 else 1240
        chunks[cy * CHUNKS_PER_SIDE + cx] = ChunkLiquid(lt, 40.0 - step * 4.0, -0.25, 0.25)

    # 2) Flat 1288 river stretch flowing South into a sloped 1288 cascade at (2, 5).
    chunks[2 * CHUNKS_PER_SIDE + 2] = ChunkLiquid(1288, 20.0, 0.0, 0.0)
    chunks[3 * CHUNKS_PER_SIDE + 2] = ChunkLiquid(1288, 20.0, 0.0, 0.0)
    chunks[4 * CHUNKS_PER_SIDE + 2] = ChunkLiquid(1288, 20.0, 0.0, 0.0)
    chunks[5 * CHUNKS_PER_SIDE + 2] = ChunkLiquid(1288, 18.0, 0.0, 0.5)
    chunks[6 * CHUNKS_PER_SIDE + 2] = ChunkLiquid(1250, 0.0, 0.0, 0.0)  # ocean mouth

    patches = build_map_liquid_rgb_patches({(0, 0): chunks}, placement)
    patch = patches[(4, 32)]

    # Check sloped 1319/1240 river became RIVER (85) pointing South-West (G < 128, B > 128)
    for cx, cy in [(10, 2), (9, 3), (8, 4), (7, 5)]:
        r, g, b = patch.getpixel((cx, cy))
        assert r == LIQUID_CODE_RIVER
        assert g < 90, f"expected Westward g < 90 at ({cx}, {cy}), got {(r, g, b)}"
        assert b > 165, f"expected Southward b > 165 at ({cx}, {cy}), got {(r, g, b)}"

    # Check flat 1288 stretch inherited Southward flow (g ~= 128, b > 200) from downstream cascade
    for cy in (2, 3, 4, 5):
        r, g, b = patch.getpixel((2, cy))
        assert r == LIQUID_CODE_RIVER
        assert 120 <= g <= 136
        assert b > 220, f"expected Southward b > 220 at (2, {cy}), got {(r, g, b)}"


def test_update_world_liquid_map_creates_rgb_preserves_patches_and_replaces_legacy_l(tmp_path: Path) -> None:
    world_size = 4
    patch_px = LIQUID_MAP_CELL_PX
    dest = tmp_path / "world" / "liquids.png"
    dest.parent.mkdir(parents=True, exist_ok=True)
    # Seed a legacy mode-"L" file first; it must be replaced cleanly by mode-"RGB" with (0, 128, 128) background.
    Image.new("L", (world_size * patch_px, world_size * patch_px), 64).save(dest, format="PNG")

    patch_a = Image.new("RGB", (patch_px, patch_px), (LIQUID_CODE_MAGMA, 128, 128))
    patch_b = Image.new("RGB", (patch_px, patch_px), (LIQUID_CODE_RIVER, 64, 240))

    out_path = update_world_liquid_map(tmp_path, world_size, {(1, 2): patch_a}, patch_px=patch_px)

    assert out_path == dest
    assert out_path.is_file()
    assert not out_path.with_name("liquids.png.tmp").exists()
    with Image.open(out_path) as img:
        assert img.mode == "RGB"
        assert img.size == (world_size * patch_px, world_size * patch_px)
        assert img.getpixel((1 * patch_px, 2 * patch_px)) == (LIQUID_CODE_MAGMA, 128, 128)
        assert img.getpixel((0, 0)) == (LIQUID_CODE_OCEAN, 128, 128)

    # Update a second map coordinate; the first map's patch must be preserved.
    update_world_liquid_map(tmp_path, world_size, {(3, 0): patch_b}, patch_px=patch_px)
    with Image.open(out_path) as img:
        assert img.mode == "RGB"
        assert img.getpixel((1 * patch_px, 2 * patch_px)) == (LIQUID_CODE_MAGMA, 128, 128)
        assert img.getpixel((3 * patch_px, 0 * patch_px)) == (LIQUID_CODE_RIVER, 64, 240)
        assert img.getpixel((0, 0)) == (LIQUID_CODE_OCEAN, 128, 128)


def test_water_mask_with_depths_reveals_shallow_reefs_and_keeps_deep_and_hazardous_opaque() -> None:
    cells = array("H", [NO_LIQUID]) * CELLS
    depths = [0] * CELLS

    # Shallow ocean block (x: 10..30, y: 10..30) with depth=0 -> ~SHALLOW_WATER_MIN_MASK (120)
    # Deep ocean block (x: 50..70, y: 10..30) with depth >= DEEP_WATER_DEPTH (140) -> 255
    # Shallow-depth magma/slime/tar blocks (depth=0) -> still 255
    for y in range(10, 30):
        for x in range(10, 30):
            cells[y * CELLS_PER_SIDE + x] = OCEAN_LIQUID_TYPE
            depths[y * CELLS_PER_SIDE + x] = 10
        for x in range(50, 70):
            cells[y * CELLS_PER_SIDE + x] = OCEAN_LIQUID_TYPE
            depths[y * CELLS_PER_SIDE + x] = DEEP_WATER_DEPTH
        for x in range(80, 100):
            cells[y * CELLS_PER_SIDE + x] = 7  # magma
            depths[y * CELLS_PER_SIDE + x] = 0
    for y in range(50, 70):
        for x in range(80, 100):
            cells[y * CELLS_PER_SIDE + x] = 1268  # slime
            depths[y * CELLS_PER_SIDE + x] = 0
        for x in range(100, 120):
            cells[y * CELLS_PER_SIDE + x] = 1284  # tar
            depths[y * CELLS_PER_SIDE + x] = 0

    mask = water_mask(cells, 512, depths=depths)
    shallow_px = mask.getpixel((20 * 4, 20 * 4))
    deep_px = mask.getpixel((60 * 4, 20 * 4))
    magma_px = mask.getpixel((90 * 4, 20 * 4))
    slime_px = mask.getpixel((90 * 4, 60 * 4))
    tar_px = mask.getpixel((110 * 4, 60 * 4))
    land_px = mask.getpixel((5 * 4, 5 * 4))

    assert SHALLOW_WATER_MIN_MASK <= shallow_px <= SHALLOW_WATER_MIN_MASK + 20
    assert deep_px == 255
    assert magma_px == 255
    assert slime_px == 255
    assert tar_px == 255
    assert land_px == 0

    reef_tile = Image.new("RGB", (512, 512), (210, 185, 130))
    rgba = apply_water_transparency(reef_tile, cells, depths=depths)
    # Shallow reef stays partially visible (~50% alpha), deep water becomes fully transparent (alpha 0).
    assert 100 <= rgba.getpixel((20 * 4, 20 * 4))[3] <= 145
    assert rgba.getpixel((60 * 4, 20 * 4))[3] == 0
    assert rgba.getpixel((5 * 4, 5 * 4))[3] == 255


def test_water_mask_with_depths_fills_cleaned_ocean_border_strips_to_255_and_validates_length() -> None:
    cells = array("H", [OCEAN_LIQUID_TYPE]) * CELLS
    depths = [0] * CELLS  # even if interior depth is 0, cleaned border strips must be 255
    for row in range(8):
        for col in range(CELLS_PER_SIDE):
            cells[row * CELLS_PER_SIDE + col] = NO_LIQUID

    mask = water_mask(cells, 512, depths=depths)
    assert mask.getpixel((64 * 4, 2 * 4)) == 255
    assert SHALLOW_WATER_MIN_MASK <= mask.getpixel((64 * 4, 64 * 4)) <= SHALLOW_WATER_MIN_MASK + 5

    with pytest.raises(ValueError, match="depth map"):
        water_mask(cells, 512, depths=[0] * 10)
