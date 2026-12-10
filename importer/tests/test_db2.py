"""Unit tests for the WDC5 `UiMapAssignment.db2` parser using synthetic binary fixtures."""

from __future__ import annotations

import struct

import pytest

from wowread.db2 import (
    UiMapAssignment,
    index_zone_assignments,
    parse_uimap_assignment_db2,
)
from wowread.errors import FormatError


def _pack_bitfield(buf: bytearray, bit_offset: int, bit_size: int, value: int) -> None:
    """Write a little-endian integer into `buf` at `[bit_offset, bit_offset + bit_size)`."""
    mask = (1 << bit_size) - 1
    current = int.from_bytes(buf, "little")
    current |= (value & mask) << bit_offset
    buf[:] = current.to_bytes(len(buf), "little")


def _build_synthetic_uimap_assignment_db2(
    rows: list[tuple[int, int, int, int, tuple[float, float], tuple[float, float], tuple[float, ...]]],
    *,
    include_encrypted_section: bool = False,
) -> bytes:
    """Build a minimal valid WDC5 `UiMapAssignment.db2` binary buffer with pallet-before-common layout."""
    record_size = 48
    field_count = 11
    map_pallet_values = sorted({row[2] for row in rows})
    map_to_pallet = {map_id: idx for idx, map_id in enumerate(map_pallet_values)}
    pallet_bytes = b"".join(struct.pack("<i", v) for v in map_pallet_values)
    common_bytes = b"\x00" * 8

    # 11 field storage descriptors matching UiMapAssignment.db2 (col 5 common, col 6 pallet)
    fsi_specs = [
        (0, 64, 0, 0, 0, 0, 0),
        (64, 64, 0, 0, 0, 0, 0),
        (128, 192, 0, 0, 0, 0, 0),
        (320, 18, 0, 5, 0, 18, 0),
        (338, 13, 0, 5, 18, 13, 0),
        (351, 0, len(common_bytes), 2, 0, 0, 0),
        (351, 4, len(pallet_bytes), 3, 31, 4, 0),
        (355, 16, 0, 5, 35, 16, 0),
        (371, 0, 0, 2, 0, 0, 0),
        (371, 0, 0, 2, 0, 0, 0),
        (371, 0, 0, 2, 0, 0, 0),
    ]
    fsi_blob = b"".join(struct.pack("<HH5I", *spec) for spec in fsi_specs)
    field_info_blob = b"\x00" * (field_count * 4)

    section_count = 2 if include_encrypted_section else 1
    header_size = 4 + 4 + 128 + struct.calcsize("<9I2H7I")
    sections_size = section_count * struct.calcsize("<Q8I")
    records_offset = header_size + sections_size + len(field_info_blob) + len(fsi_blob) + len(pallet_bytes) + len(common_bytes)

    record_blobs: list[bytes] = []
    for assignment_id, ui_map_id, map_id, area_id, ui_min, ui_max, region in rows:
        rb = bytearray(record_size)
        struct.pack_into("<2f", rb, 0, *ui_min)
        struct.pack_into("<2f", rb, 8, *ui_max)
        struct.pack_into("<6f", rb, 16, *region)
        _pack_bitfield(rb, 320, 18, assignment_id)
        _pack_bitfield(rb, 338, 13, ui_map_id)
        _pack_bitfield(rb, 351, 4, map_to_pallet[map_id])
        _pack_bitfield(rb, 355, 16, area_id)
        record_blobs.append(bytes(rb))

    sections_blob = struct.pack("<Q8I", 0, records_offset, len(rows), 0, 0, 0, 0, 0, 0)
    if include_encrypted_section:
        enc_offset = records_offset + len(rows) * record_size
        sections_blob += struct.pack("<Q8I", 0xDEADBEEF, enc_offset, 1, 0, 0, 0, 0, 0, 0)

    schema = b"SYNTHETIC_TEST_SCHEMA".ljust(128, b"\x00")
    main_header = struct.pack(
        "<9I2H7I",
        len(rows),
        field_count,
        record_size,
        0,
        0x11111111,
        0xC9CC8DFB,
        0,
        0,
        0,
        0,
        0,
        field_count,
        40,
        0,
        len(fsi_blob),
        len(common_bytes),
        len(pallet_bytes),
        section_count,
    )
    payload = b"WDC5" + struct.pack("<I", 5) + schema + main_header + sections_blob + field_info_blob + fsi_blob + pallet_bytes + common_bytes + b"".join(record_blobs)
    if include_encrypted_section:
        payload += b"\x00" * record_size
    return payload


def test_parse_uimap_assignment_db2_and_index() -> None:
    """Parser decodes pallet map IDs accurately, skips encrypted sections, and indexes zone maps."""
    data = _build_synthetic_uimap_assignment_db2(
        [
            (100, 1453, 0, 1519, (0.0, 0.0), (1.0, 1.0), (-9154.0, -14.0, -1e6, -7996.0, 1723.0, 1e6)),
            (101, 2521, 2991, 16593, (0.0, 0.0), (1.0, 1.0), (1248.0, -1331.0, -1e6, 4956.0, 4231.0, 1e6)),
            (102, 947, 0, 0, (0.0, 0.0), (1.0, 1.0), (-16000.0, -19000.0, -1e6, 7500.0, 16000.0, 1e6)),
            (103, 1460, 489, 3277, (0.0, 0.0), (1.0, 1.0), (862.0, 895.0, -1e6, 1627.0, 2041.0, 1e6)),
            (104, 1429, 0, 12, (0.1, 0.1), (0.9, 0.9), (-10254.0, -1935.0, -1e6, -7939.0, 1535.0, 1e6)),
        ],
        include_encrypted_section=True,
    )
    rows = parse_uimap_assignment_db2(data)
    assert len(rows) == 5
    assert rows[0].ui_map_id == 1453
    assert rows[0].map_id == 0
    assert rows[1].ui_map_id == 2521
    assert rows[1].map_id == 2991

    indexed = index_zone_assignments(rows, allowed_map_ids=frozenset({0, 1, 2991}))
    assert set(indexed.keys()) == {1453, 2521}
    assert 947 not in indexed
    assert 1460 not in indexed
    assert 1429 not in indexed


def test_pct_to_wow_coords_corners_and_center() -> None:
    """`pct_to_wow_coords` maps (0%, 0%) to (max_x, max_y) and (100%, 100%) to (min_x, min_y)."""
    assignment = UiMapAssignment(
        assignment_id=1,
        ui_map_id=1453,
        map_id=0,
        area_id=1519,
        ui_min=(0.0, 0.0),
        ui_max=(1.0, 1.0),
        min_x=-9000.0,
        min_y=0.0,
        min_z=-1000.0,
        max_x=-8000.0,
        max_y=1000.0,
        max_z=1000.0,
    )
    assert assignment.pct_to_wow_coords(0.0, 0.0) == (-8000.0, 1000.0)
    assert assignment.pct_to_wow_coords(100.0, 100.0) == (-9000.0, 0.0)
    assert assignment.pct_to_wow_coords(50.0, 25.0) == (-8250.0, 500.0)


def test_parse_uimap_assignment_db2_rejects_bad_magic_and_truncation() -> None:
    """Invalid magic or truncated buffers raise `FormatError`."""
    with pytest.raises(FormatError):
        parse_uimap_assignment_db2(b"WDC4" + b"\x00" * 300)
    with pytest.raises(FormatError):
        parse_uimap_assignment_db2(b"WDC5" + b"\x00" * 20)
