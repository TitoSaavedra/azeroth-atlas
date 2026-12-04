"""MH2O liquid parsing on synthetic bytes: instances with and without an exists bitmap, offsets into the right chunk and
tile, several layers, the liquid type ids, and the format errors. No game file is used.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass, field

import pytest

from wowread.adt import (
    CELLS_PER_SIDE,
    NO_LIQUID,
    ChunkLiquid,
    parse_liquid_cells,
    parse_liquid_depths,
    parse_mh2o_chunks,
    read_liquid_cells,
    read_liquid_depths,
    read_mh2o_chunks,
)
from wowread.errors import FormatError

HEADERS_SIZE = 256 * 12
INSTANCE_SIZE = 24


@dataclass
class Instance:
    liquid_type: int
    x: int = 0
    y: int = 0
    width: int = 8
    height: int = 8
    exists: int | None = None  # 64-bit bitmap, or None for "no bitmap"


@dataclass
class Chunk:
    index: int  # map chunk, row-major: index = chunk_y * 16 + chunk_x
    instances: list[Instance] = field(default_factory=list)


def build_mh2o(chunks: list[Chunk]) -> bytes:
    """Assemble an MH2O payload from synthetic chunks.

    Args:
        chunks: The chunks to write, each with its instances. Chunks without instances are left empty.

    Returns:
        The payload: 256 chunk headers, then the instances and bitmaps. Offsets count from the payload start."""
    headers = bytearray(HEADERS_SIZE)
    body = bytearray()
    for chunk in chunks:
        if not chunk.instances:
            continue
        instances_offset = HEADERS_SIZE + len(body)
        bitmap_offsets: list[int] = []
        # instances first, then bitmaps, all inside the body
        instance_block = bytearray()
        for _ in chunk.instances:
            instance_block += bytes(INSTANCE_SIZE)
        body += instance_block
        for instance in chunk.instances:
            if instance.exists is None:
                bitmap_offsets.append(0)
            else:
                bitmap_offsets.append(HEADERS_SIZE + len(body))
                body += struct.pack("<Q", instance.exists)
        for position, (instance, bitmap_offset) in enumerate(zip(chunk.instances, bitmap_offsets, strict=True)):
            at = instances_offset - HEADERS_SIZE + position * INSTANCE_SIZE
            packed = struct.pack(
                "<HHffBBBBII",
                instance.liquid_type,
                0,
                0.0,
                0.0,
                instance.x,
                instance.y,
                instance.width,
                instance.height,
                bitmap_offset,
                0,
            )
            body[at : at + INSTANCE_SIZE] = packed
        struct.pack_into("<3I", headers, chunk.index * 12, instances_offset, len(chunk.instances), 0)
    return bytes(headers) + bytes(body)


def cell(cells: bytes, x: int, y: int) -> int:
    """Return the liquid value of one cell.

    Args:
        cells: The 128 x 128 cell map.
        x: Cell column.
        y: Cell row.

    Returns:
        The cell byte (`NO_LIQUID` or a liquid type id)."""
    return cells[y * CELLS_PER_SIDE + x]


def chunk_origin(index: int) -> tuple[int, int]:
    """Return the cell position of the north-west tile of a map chunk.

    Args:
        index: Map chunk index, row-major over 16 chunks per row.

    Returns:
        The (column, row) of its first cell."""
    return (index % 16) * 8, (index // 16) * 8


def test_an_adt_without_liquid_has_no_liquid_cell() -> None:
    cells = parse_liquid_cells(build_mh2o([]))

    assert len(cells) == CELLS_PER_SIDE * CELLS_PER_SIDE
    assert set(cells) == {NO_LIQUID}


def test_a_full_chunk_without_bitmap_is_liquid_across_its_64_tiles() -> None:
    cells = parse_liquid_cells(build_mh2o([Chunk(index=17, instances=[Instance(liquid_type=1)])]))

    origin_x, origin_y = chunk_origin(17)
    covered = [
        (x, y) for y in range(CELLS_PER_SIDE) for x in range(CELLS_PER_SIDE) if cells[y * CELLS_PER_SIDE + x] != NO_LIQUID
    ]
    assert sorted(covered) == sorted((origin_x + dx, origin_y + dy) for dy in range(8) for dx in range(8))
    assert cell(cells, origin_x, origin_y) == 1


def test_offsets_place_the_rectangle_in_the_right_chunk_and_tile() -> None:
    cells = parse_liquid_cells(build_mh2o([Chunk(index=17, instances=[Instance(3, x=2, y=3, width=2, height=1)])]))

    origin_x, origin_y = chunk_origin(17)
    assert cell(cells, origin_x + 2, origin_y + 3) == 3
    assert cell(cells, origin_x + 3, origin_y + 3) == 3
    assert cell(cells, origin_x + 1, origin_y + 3) == NO_LIQUID  # one tile left of the rectangle
    assert cell(cells, origin_x + 2, origin_y + 4) == NO_LIQUID  # one row below it
    assert sum(1 for value in cells if value != NO_LIQUID) == 2


def test_an_exists_bitmap_keeps_only_the_tiles_it_marks() -> None:
    # Bit 0 is tile (0, 0) and bit 63 is tile (7, 7) of the chunk; the other 62 tiles are empty.
    mask = (1 << 0) | (1 << 63)
    cells = parse_liquid_cells(build_mh2o([Chunk(index=0, instances=[Instance(0, exists=mask)])]))

    liquid = {(x, y) for y in range(CELLS_PER_SIDE) for x in range(CELLS_PER_SIDE) if cell(cells, x, y) != NO_LIQUID}
    assert liquid == {(0, 0), (7, 7)}
    assert cell(cells, 0, 0) == 0  # water is type 0, not "no liquid"


def test_the_bitmap_is_read_row_by_row_for_a_single_row() -> None:
    row_two = 0xFF << (2 * 8)  # the whole second row (y = 2) of tiles
    cells = parse_liquid_cells(build_mh2o([Chunk(index=33, instances=[Instance(2, exists=row_two)])]))

    origin_x, origin_y = chunk_origin(33)
    marked = {(x, y) for y in range(CELLS_PER_SIDE) for x in range(CELLS_PER_SIDE) if cell(cells, x, y) != NO_LIQUID}
    assert marked == {(origin_x + dx, origin_y + 2) for dx in range(8)}


def test_later_layers_win_where_they_overlap() -> None:
    cells = parse_liquid_cells(
        build_mh2o(
            [
                Chunk(
                    index=5,
                    instances=[
                        Instance(0, x=0, y=0, width=8, height=8),  # water everywhere in the chunk
                        Instance(2, x=4, y=4, width=4, height=4),  # magma over its lower-right quarter
                    ],
                )
            ]
        )
    )

    origin_x, origin_y = chunk_origin(5)
    assert cell(cells, origin_x + 1, origin_y + 1) == 0
    assert cell(cells, origin_x + 5, origin_y + 5) == 2


def test_several_chunks_keep_their_own_liquid_types() -> None:
    cells = parse_liquid_cells(
        build_mh2o(
            [
                Chunk(index=0, instances=[Instance(0, width=1, height=1)]),  # water
                Chunk(index=255, instances=[Instance(1, width=1, height=1)]),  # ocean, the last chunk
                Chunk(index=16, instances=[Instance(2, width=1, height=1)]),  # magma, first tile of chunk row 1
                Chunk(index=1, instances=[Instance(3, width=1, height=1)]),  # slime
            ]
        )
    )

    assert cell(cells, 0, 0) == 0
    assert cell(cells, 15 * 8, 15 * 8) == 1
    assert cell(cells, 0, 8) == 2
    assert cell(cells, 8, 0) == 3


def test_the_liquid_type_ids_are_kept_as_they_are_up_to_uint16() -> None:
    cells = parse_liquid_cells(build_mh2o([Chunk(index=0, instances=[Instance(liquid_type=1250, width=1, height=1)])]))

    assert cell(cells, 0, 0) == 1250


def test_the_empty_cell_value_is_not_a_liquid_type() -> None:
    payload = build_mh2o([Chunk(index=0, instances=[Instance(liquid_type=NO_LIQUID, width=1, height=1)])])

    with pytest.raises(FormatError, match="reserved"):
        parse_liquid_cells(payload)


def test_a_rectangle_that_leaves_its_chunk_is_a_format_error() -> None:
    payload = build_mh2o([Chunk(index=0, instances=[Instance(0, x=7, width=2, height=1)])])

    with pytest.raises(FormatError, match="leaves its 8 x 8 tiles"):
        parse_liquid_cells(payload)


def test_a_truncated_payload_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="chunk headers"):
        parse_liquid_cells(bytes(100))


def test_an_instance_past_the_end_of_the_payload_is_a_format_error() -> None:
    payload = bytearray(build_mh2o([Chunk(index=0, instances=[Instance(0)])]))
    struct.pack_into("<3I", payload, 0, len(payload), 1, 0)  # the instance now starts at the very end

    with pytest.raises(FormatError, match="runs past the payload"):
        parse_liquid_cells(bytes(payload))


def _chunk(chunk_id: str, payload: bytes) -> bytes:
    """Build a top-level chunk: reversed id, uint32 LE size, then the payload.

    Args:
        chunk_id: Four-letter chunk id, as written in the documentation (for example `MH2O`).
        payload: The chunk payload.

    Returns:
        The encoded chunk bytes."""
    return chunk_id.encode("ascii")[::-1] + struct.pack("<I", len(payload)) + payload


def test_an_adt_root_yields_its_liquid_cells_from_the_mh2o_chunk() -> None:
    mh2o = build_mh2o([Chunk(index=0, instances=[Instance(1, width=1, height=1)])])
    root = _chunk("MVER", struct.pack("<I", 18)) + _chunk("MH2O", mh2o) + _chunk("MFBO", bytes(8))

    cells = read_liquid_cells(root)

    assert cells is not None
    assert cell(cells, 0, 0) == 1


def test_an_adt_root_without_mh2o_has_no_liquid_data() -> None:
    root = _chunk("MVER", struct.pack("<I", 18)) + _chunk("MHDR", bytes(64))

    assert read_liquid_cells(root) is None
    assert read_liquid_depths(root) is None
    assert read_mh2o_chunks(root) is None


def _build_mh2o_with_heights(
    chunk_index: int,
    instances: list[tuple[int, int, float, float, int, int, int, int, int | None, list[float] | None, bool]],
) -> bytes:
    """Build an MH2O payload with explicit vertex_format, min/max height, exists mask, and height_map floats."""
    headers = bytearray(HEADERS_SIZE)
    body = bytearray()
    instances_offset = HEADERS_SIZE
    inst_block = bytearray(len(instances) * INSTANCE_SIZE)
    body += inst_block

    for pos, (lt, lvf, minh, maxh, xo, yo, w, h, exists, heights, add_depth) in enumerate(instances):
        ex_off = 0
        if exists is not None:
            ex_off = HEADERS_SIZE + len(body)
            body += struct.pack("<Q", exists)
        vert_off = 0
        if heights is not None:
            vert_off = HEADERS_SIZE + len(body)
            body += struct.pack(f"<{len(heights)}f", *heights)
            if add_depth:
                body += bytes(len(heights))
        struct.pack_into(
            "<HHffBBBBII",
            body,
            pos * INSTANCE_SIZE,
            lt,
            lvf,
            minh,
            maxh,
            xo,
            yo,
            w,
            h,
            ex_off,
            vert_off,
        )
    struct.pack_into("<3I", headers, chunk_index * 12, instances_offset, len(instances), 0)
    return bytes(headers) + bytes(body)


def test_parse_mh2o_chunks_extracts_height_and_downhill_gradient() -> None:
    # 2x2 tiles -> 3x3 vertices. Height decreases South (+y) and West (-x): h(x, y) = 20 + x - 2*y.
    # Uphill gradient is (+1, -2), so downhill (-grad h) must be (-1, +2) (SW).
    heights = [20.0 + float(vx) - 2.0 * float(vy) for vy in range(3) for vx in range(3)]
    payload = _build_mh2o_with_heights(
        5,
        [(1288, 20340, 16.0, 22.0, 0, 0, 2, 2, None, heights, True)],
    )

    chunks = parse_mh2o_chunks(payload)

    assert len(chunks) == 256
    assert chunks[0] is None
    c5 = chunks[5]
    assert isinstance(c5, ChunkLiquid)
    assert c5.liquid_type == 1288
    assert c5.mean_height == pytest.approx(sum(heights) / len(heights))
    assert c5.grad_x == pytest.approx(-1.0, abs=1e-5)
    assert c5.grad_y == pytest.approx(2.0, abs=1e-5)


def test_parse_mh2o_chunks_ignores_inactive_zero_vertices_in_exists_bitmap() -> None:
    # Only tile (0, 0) is active (bit 0). Vertices around tile (0, 0) are (0,0), (1,0), (0,1), (1,1);
    # unused vertices hold 0.0 and must be ignored.
    w, h = 2, 2
    heights = [0.0] * ((w + 1) * (h + 1))
    # Set active corner heights: h(vx, vy) = 50.0 - 1.5 * vy (flows pure South: grad_x=0, grad_y=+1.5)
    for vy in (0, 1):
        for vx in (0, 1):
            heights[vy * (w + 1) + vx] = 50.0 - 1.5 * vy
    payload = _build_mh2o_with_heights(
        0,
        [(1240, 0, 48.5, 50.0, 0, 0, w, h, 0x1, heights, False)],
    )

    c0 = parse_mh2o_chunks(payload)[0]
    assert c0 is not None
    assert c0.mean_height == pytest.approx(49.25)
    assert c0.grad_x == pytest.approx(0.0, abs=1e-5)
    assert c0.grad_y == pytest.approx(1.5, abs=1e-5)


def test_parse_mh2o_chunks_prioritizes_special_and_river_layers_over_lake() -> None:
    # Layer 0: full 1240 lake; Layer 1: smaller 1288 river -> 1288 must win.
    # Chunk 1: Layer 0: 1288 river; Layer 1: smaller 7 magma -> magma must win.
    mh2o_river = _build_mh2o_with_heights(
        0,
        [
            (1240, 0, 21.0, 21.0, 0, 0, 8, 8, None, None, False),
            (1288, 0, 21.2, 21.8, 0, 0, 2, 2, None, None, False),
        ],
    )
    chunks_river = parse_mh2o_chunks(mh2o_river)
    assert chunks_river[0] is not None
    assert chunks_river[0].liquid_type == 1288
    assert chunks_river[0].mean_height == pytest.approx(21.5)

    mh2o_magma = _build_mh2o_with_heights(
        1,
        [
            (1288, 0, 10.0, 10.0, 0, 0, 8, 8, None, None, False),
            (7, 0, 12.0, 12.0, 0, 0, 1, 1, None, None, False),
        ],
    )
    chunks_magma = read_mh2o_chunks(_chunk("MH2O", mh2o_magma))
    assert chunks_magma is not None
    assert chunks_magma[1] is not None
    assert chunks_magma[1].liquid_type == 7


def _build_mh2o_with_vertex_blocks(
    chunk_instances: list[tuple[int, int, int, int, int, int, int, int | None, bytes | None]],
) -> bytes:
    """Build an MH2O payload with explicit `(chunk_index, liquid_type, lvf, xo, yo, w, h, exists, vertex_bytes)`."""
    headers = bytearray(HEADERS_SIZE)
    body = bytearray()
    by_chunk: dict[int, list[tuple[int, int, int, int, int, int, int | None, bytes | None]]] = {}
    for chunk_index, lt, lvf, xo, yo, w, h, exists, vbytes in chunk_instances:
        by_chunk.setdefault(chunk_index, []).append((lt, lvf, xo, yo, w, h, exists, vbytes))

    for chunk_index, instances in by_chunk.items():
        instances_offset = HEADERS_SIZE + len(body)
        body += bytearray(len(instances) * INSTANCE_SIZE)
        for pos, (lt, lvf, xo, yo, w, h, exists, vbytes) in enumerate(instances):
            ex_off = 0
            if exists is not None:
                ex_off = HEADERS_SIZE + len(body)
                body += struct.pack("<Q", exists)
            vert_off = 0
            if vbytes is not None:
                vert_off = HEADERS_SIZE + len(body)
                body += vbytes
            at = instances_offset - HEADERS_SIZE + pos * INSTANCE_SIZE
            struct.pack_into(
                "<HHffBBBBII",
                body,
                at,
                lt,
                lvf,
                0.0,
                0.0,
                xo,
                yo,
                w,
                h,
                ex_off,
                vert_off,
            )
        struct.pack_into("<3I", headers, chunk_index * 12, instances_offset, len(instances), 0)
    return bytes(headers) + bytes(body)


def test_parse_liquid_depths_extracts_lvf0_lvf2_lvf3_and_defaults_missing_to_255() -> None:
    # Chunk 0: 2x1 tiles (3x2 vertices) with LVF 0 (height_map + depth_map).
    # Vertex depths: top row [0, 20, 40], bottom row [20, 40, 200]
    # Tile (0,0) corners: (0,20,20,40) -> avg 20; Tile (1,0) corners: (20,40,40,200) -> avg 75.
    lvf0_heights = struct.pack("<6f", *([10.0] * 6))
    lvf0_depths = bytes([0, 20, 40, 20, 40, 200])

    # Chunk 1: 1x1 tile (2x2 vertices) with LVF 2 (depth_map only) and inferred lvf>=42.
    lvf2_depths = bytes([10, 10, 30, 30])  # avg 20

    # Chunk 2: 1x1 tile (2x2 vertices) with LVF 3 (height + uv + depth_map).
    lvf3_vbytes = struct.pack("<4f", 0.0, 0.0, 0.0, 0.0) + bytes(4 * 4) + bytes([100, 120, 140, 160])  # avg 130

    # Chunk 3: 1x1 tile with offset_vertex_data == 0 -> depth 255.
    # Chunk 4: 1x1 tile with LVF 1 (height + uv, no depth_map) -> depth 255.
    lvf1_vbytes = struct.pack("<4f", 0.0, 0.0, 0.0, 0.0) + bytes(4 * 4)

    payload = _build_mh2o_with_vertex_blocks(
        [
            (0, 1250, 0, 0, 0, 2, 1, None, lvf0_heights + lvf0_depths),
            (1, 1240, 20340, 0, 0, 1, 1, None, lvf2_depths),
            (2, 1288, 3, 0, 0, 1, 1, None, lvf3_vbytes),
            (3, 1250, 0, 0, 0, 1, 1, None, None),
            (4, 7, 1, 0, 0, 1, 1, None, lvf1_vbytes),
        ]
    )

    depths = parse_liquid_depths(payload)
    assert len(depths) == CELLS_PER_SIDE * CELLS_PER_SIDE
    assert depths[0] == 20
    assert depths[1] == 75
    assert depths[8] == 20
    assert depths[16] == 130
    assert depths[24] == 255
    assert depths[32] == 255
    assert depths[5] == 0  # NO_LIQUID cell stays 0

    root_depths = read_liquid_depths(_chunk("MH2O", payload))
    assert root_depths == depths
