"""WDC5 DB2 parser for `dbfilesclient/uimapassignment.db2`.

Verified against WoW Forever client builds `1.60.1.70399` and `1.60.1.71346` (`WDC5`, layout hash `0xC9CC8DFB`).
In WDC5 files, the header block order after field storage descriptors is:
`field_storage_info` -> `pallet_data` -> `common_data`.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import struct

from .errors import FormatError
from .storage import CascStorage

STANDARD_UIMAP_ASSIGNMENT_DB2_FDID: int = 1957219
UIMAP_ASSIGNMENT_LAYOUT_HASH: int = 0xC9CC8DFB
WORLD_UIMAP_ID: int = 947

_WDC5_MAGIC: bytes = b"WDC5"
_SCHEMA_OFFSET: int = 8
_SCHEMA_SIZE: int = 128
_MAIN_HEADER_OFFSET: int = _SCHEMA_OFFSET + _SCHEMA_SIZE
_MAIN_HEADER_AFTER_SCHEMA = struct.Struct("<9I2H7I")
_SECTION_HEADER = struct.Struct("<Q8I")
_FIELD_INFO = struct.Struct("<hh")
_FIELD_STORAGE_INFO = struct.Struct("<HH5I")

_STORAGE_BITPACKED: int = 1
_STORAGE_COMMON: int = 2
_STORAGE_PALLET: int = 3
_STORAGE_PALLET_ARRAY: int = 4
_STORAGE_BITPACKED_SIGNED: int = 5


@dataclass(frozen=True, slots=True)
class _Wdc5Section:
    """Parsed WDC5 section header."""

    tact_key_hash: int
    file_offset: int
    record_count: int


@dataclass(frozen=True, slots=True)
class _FieldStorageInfo:
    """Parsed WDC5 field storage descriptor."""

    field_offset_bits: int
    field_size_bits: int
    additional_data_size: int
    storage_type: int
    val1: int
    val2: int
    val3: int


@dataclass(frozen=True, slots=True)
class UiMapAssignment:
    """Decoded `UiMapAssignment.db2` row mapping a `ui_map_id` to WoW world bounds.

    Attributes:
        assignment_id: Unique `UiMapAssignment` record ID.
        ui_map_id: UI map identifier (`UiMapID`).
        map_id: WoW continent/instance map ID (`0` Eastern Kingdoms, `1` Kalimdor, `2991` Zephras Isle, etc.).
        area_id: Associated `AreaTable` ID (`0` for continent/world maps).
        ui_min: Normalized UI rectangle minimum `(x, y)`.
        ui_max: Normalized UI rectangle maximum `(x, y)`.
        min_x: Minimum WoW X coordinate (South edge, in yards).
        min_y: Minimum WoW Y coordinate (East edge, in yards).
        min_z: Minimum WoW Z coordinate (in yards).
        max_x: Maximum WoW X coordinate (North edge, in yards).
        max_y: Maximum WoW Y coordinate (West edge, in yards).
        max_z: Maximum WoW Z coordinate (in yards).
    """

    assignment_id: int
    ui_map_id: int
    map_id: int
    area_id: int
    ui_min: tuple[float, float]
    ui_max: tuple[float, float]
    min_x: float
    min_y: float
    min_z: float
    max_x: float
    max_y: float
    max_z: float

    def pct_to_wow_coords(self, x_pct: float, y_pct: float) -> tuple[float, float]:
        """Convert QuestieDB zone percentages `(x_pct, y_pct)` in `0..100` to WoW world `(wow_x, wow_y)`.

        In WoW zone maps, `x_pct` increases West -> East (`max_y` -> `min_y`) and `y_pct` increases
        North -> South (`max_x` -> `min_x`).

        Args:
            x_pct: Horizontal map percentage in `[0, 100]`.
            y_pct: Vertical map percentage in `[0, 100]`.

        Returns:
            Tuple `(wow_x, wow_y)` in WoW world yards.
        """
        wow_x = self.max_x - (y_pct / 100.0) * (self.max_x - self.min_x)
        wow_y = self.max_y - (x_pct / 100.0) * (self.max_y - self.min_y)
        return (wow_x, wow_y)


def _read_bits(record_bytes: bytes, bit_offset: int, bit_size: int, *, signed: bool = False) -> int:
    """Extract a little-endian integer bitfield from a single WDC5 record buffer.

    Args:
        record_bytes: Raw bytes of one DB2 record.
        bit_offset: Starting bit offset from bit 0 of the record.
        bit_size: Bit width of the field.
        signed: Whether to sign-extend the extracted integer.

    Returns:
        Extracted integer value (`0` when `bit_size <= 0`).
    """
    if bit_size <= 0:
        return 0
    value = int.from_bytes(record_bytes, "little")
    raw = (value >> bit_offset) & ((1 << bit_size) - 1)
    if signed and (raw & (1 << (bit_size - 1))):
        raw -= 1 << bit_size
    return raw


def _read_scalar_int(
    record_bytes: bytes,
    fsis: list[_FieldStorageInfo],
    pallets: dict[int, bytes],
    col: int,
    *,
    signed_pallet: bool = True,
) -> int:
    """Decode one scalar integer field from a WDC5 record using its storage descriptor.

    Args:
        record_bytes: Raw bytes of one DB2 record.
        fsis: Parsed field storage descriptors for the table.
        pallets: Pallet byte buffers keyed by column index.
        col: Column index to decode.
        signed_pallet: Whether pallet entries are signed 32-bit integers.

    Returns:
        Decoded integer value.

    Raises:
        FormatError: If `col` is out of range or a pallet lookup runs past the pallet buffer.
    """
    if col < 0 or col >= len(fsis):
        raise FormatError(f"WDC5 column index {col} out of range (have {len(fsis)} descriptors)")
    fsi = fsis[col]
    if fsi.storage_type == _STORAGE_COMMON:
        return fsi.val1
    is_signed = fsi.storage_type == _STORAGE_BITPACKED_SIGNED
    raw = _read_bits(record_bytes, fsi.field_offset_bits, fsi.field_size_bits, signed=is_signed)
    if fsi.storage_type == _STORAGE_PALLET:
        pallet = pallets.get(col)
        if pallet is None or (raw + 1) * 4 > len(pallet):
            raise FormatError(f"WDC5 pallet index {raw} out of bounds for column {col}")
        fmt = "<i" if signed_pallet else "<I"
        return int(struct.unpack_from(fmt, pallet, raw * 4)[0])
    if fsi.storage_type in (0, _STORAGE_BITPACKED, _STORAGE_BITPACKED_SIGNED):
        return raw
    raise FormatError(f"Unsupported WDC5 storage_type={fsi.storage_type} on column {col}")


def parse_uimap_assignment_db2(data: bytes) -> list[UiMapAssignment]:
    """Parse `UiMapAssignment.db2` (WDC5 format) into typed assignment rows.

    Unencrypted sections are decoded; encrypted sections (`tact_key_hash != 0`) are skipped.

    Args:
        data: Decoded bytes of `dbfilesclient/uimapassignment.db2`.

    Returns:
        List of parsed :class:`UiMapAssignment` rows.

    Raises:
        FormatError: If the file is truncated, does not have `WDC5` magic, or has an incompatible record/field layout.
    """
    min_header_len = _MAIN_HEADER_OFFSET + _MAIN_HEADER_AFTER_SCHEMA.size
    if len(data) < min_header_len:
        raise FormatError(f"UiMapAssignment.db2 truncated: {len(data)} bytes < {min_header_len}")
    if data[:4] != _WDC5_MAGIC:
        raise FormatError(f"Expected WDC5 magic in UiMapAssignment.db2, got {data[:4]!r}")

    vals = _MAIN_HEADER_AFTER_SCHEMA.unpack_from(data, _MAIN_HEADER_OFFSET)
    field_count = vals[1]
    record_size = vals[2]
    fsi_size = vals[14]
    pallet_size = vals[16]
    section_count = vals[17]

    if record_size < 40:
        raise FormatError(f"UiMapAssignment.db2 record_size={record_size} is smaller than 40 bytes")

    offset = min_header_len
    sections_end = offset + section_count * _SECTION_HEADER.size
    if sections_end > len(data):
        raise FormatError("UiMapAssignment.db2 truncated in section headers")

    sections: list[_Wdc5Section] = []
    for _ in range(section_count):
        sec_vals = _SECTION_HEADER.unpack_from(data, offset)
        sections.append(_Wdc5Section(tact_key_hash=sec_vals[0], file_offset=sec_vals[1], record_count=sec_vals[2]))
        offset += _SECTION_HEADER.size

    offset += field_count * _FIELD_INFO.size
    if offset + fsi_size + pallet_size > len(data):
        raise FormatError("UiMapAssignment.db2 truncated in field storage info or pallet data")

    fsi_count = fsi_size // _FIELD_STORAGE_INFO.size
    if fsi_count < 8:
        raise FormatError(f"UiMapAssignment.db2 has only {fsi_count} field descriptors, expected at least 8")

    fsis = [
        _FieldStorageInfo(*_FIELD_STORAGE_INFO.unpack_from(data, offset + idx * _FIELD_STORAGE_INFO.size))
        for idx in range(fsi_count)
    ]
    offset += fsi_size

    pallets: dict[int, bytes] = {}
    pallet_offset = offset
    for col_idx, fsi in enumerate(fsis):
        if fsi.storage_type in (_STORAGE_PALLET, _STORAGE_PALLET_ARRAY):
            end = pallet_offset + fsi.additional_data_size
            if end > len(data):
                raise FormatError(f"UiMapAssignment.db2 pallet for column {col_idx} exceeds file size")
            pallets[col_idx] = data[pallet_offset:end]
            pallet_offset = end

    rows: list[UiMapAssignment] = []
    for sec in sections:
        if sec.tact_key_hash != 0:
            continue
        sec_end = sec.file_offset + sec.record_count * record_size
        if sec_end > len(data):
            raise FormatError("UiMapAssignment.db2 section records exceed file size")
        for rec_idx in range(sec.record_count):
            rec_start = sec.file_offset + rec_idx * record_size
            rb = data[rec_start : rec_start + record_size]
            ui_min = struct.unpack_from("<2f", rb, 0)
            ui_max = struct.unpack_from("<2f", rb, 8)
            min_x, min_y, min_z, max_x, max_y, max_z = struct.unpack_from("<6f", rb, 16)
            rows.append(
                UiMapAssignment(
                    assignment_id=_read_scalar_int(rb, fsis, pallets, 3, signed_pallet=False),
                    ui_map_id=_read_scalar_int(rb, fsis, pallets, 4, signed_pallet=False),
                    map_id=_read_scalar_int(rb, fsis, pallets, 6, signed_pallet=True),
                    area_id=_read_scalar_int(rb, fsis, pallets, 7, signed_pallet=False),
                    ui_min=(ui_min[0], ui_min[1]),
                    ui_max=(ui_max[0], ui_max[1]),
                    min_x=min_x,
                    min_y=min_y,
                    min_z=min_z,
                    max_x=max_x,
                    max_y=max_y,
                    max_z=max_z,
                )
            )
    return rows


def index_zone_assignments(
    rows: list[UiMapAssignment],
    *,
    allowed_map_ids: frozenset[int] | None = None,
) -> dict[int, UiMapAssignment]:
    """Index full-frame zone `UiMapAssignment` rows by `ui_map_id`.

    Filters out the multi-continent Azeroth world map (`ui_map_id == 947`), sub-rectangle overlays whose
    `(ui_min, ui_max)` is not `((0, 0), (1, 1))`, degenerate zero-area regions, and maps outside `allowed_map_ids`.

    Args:
        rows: Parsed :class:`UiMapAssignment` rows.
        allowed_map_ids: Optional set of permitted continent `map_id` values (for example `{0, 1, 2991}`).

    Returns:
        Dictionary mapping `ui_map_id` to its :class:`UiMapAssignment`.
    """
    indexed: dict[int, UiMapAssignment] = {}
    for row in rows:
        if row.ui_map_id == WORLD_UIMAP_ID:
            continue
        if allowed_map_ids is not None and row.map_id not in allowed_map_ids:
            continue
        if row.ui_min != (0.0, 0.0) or row.ui_max != (1.0, 1.0):
            continue
        if row.max_x <= row.min_x or row.max_y <= row.min_y:
            continue
        indexed.setdefault(row.ui_map_id, row)
    return indexed


def load_uimap_assignments(
    wow_root: Path,
    *,
    product: str = "wowf",
    allowed_map_ids: frozenset[int] | None = None,
    fdid: int = STANDARD_UIMAP_ASSIGNMENT_DB2_FDID,
) -> dict[int, UiMapAssignment]:
    """Read and index `dbfilesclient/uimapassignment.db2` from the local read-only CASC store.

    Args:
        wow_root: WoW install root containing `Data/` and `.build.info`.
        product: TACT product identifier (defaults to `"wowf"`).
        allowed_map_ids: Optional set of permitted continent `map_id` values.
        fdid: FileDataID of `UiMapAssignment.db2` (defaults to `1957219`).

    Returns:
        Dictionary mapping `ui_map_id` to its :class:`UiMapAssignment`.
    """
    with CascStorage(wow_root, product) as storage:
        raw = storage.read_fdid(fdid)
    rows = parse_uimap_assignment_db2(raw)
    return index_zone_assignments(rows, allowed_map_ids=allowed_map_ids)
