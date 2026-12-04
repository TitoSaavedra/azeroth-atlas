"""Read-only probe of WoW Forever maps (`Map.db2`, `UiMap.db2`, `UiMapAssignment.db2`, WDT `MAID`, and island detection).

Usage:
    uv run --project importer python .me/research/forever-maps/scripts/probe_forever_maps.py \
        "G:/BattleNet/World of Warcraft" \
        --listfile "C:/Users/TitoS/AppData/Local/Temp/wowmap-research/community-listfile.csv"
"""

from __future__ import annotations

import argparse
import struct
import zlib
from collections import Counter, deque
from dataclasses import dataclass
from pathlib import Path

from wowread.blte import BLTE_MAGIC
from wowread.errors import EncryptedBlockError, FormatError, MissingFileError
from wowread.listfile import Listfile
from wowread.storage import CascStorage
from wowread.wdt import GRID_SIZE, MapFileDataIDs, iter_chunks, maid_index, parse_maid

STANDARD_MAP_DB2_FDID = 1349477
STANDARD_UIMAP_DB2_FDID = 1957206
STANDARD_UIMAP_ASSIGNMENT_DB2_FDID = 1957219
STANDARD_AREATABLE_DB2_FDID = 1353545

MAP_DB2_PATH = "dbfilesclient/map.db2"
UIMAP_DB2_PATH = "dbfilesclient/uimap.db2"
UIMAP_ASSIGNMENT_DB2_PATH = "dbfilesclient/uimapassignment.db2"
AREATABLE_DB2_PATH = "dbfilesclient/areatable.db2"

INSTANCE_TYPE_NAMES: dict[int, str] = {
    0: "OpenWorld",
    1: "Party",
    2: "Raid",
    3: "PvP/BG",
    4: "Arena",
    5: "Scenario",
}

WORLD_OFFSETS: dict[int, tuple[int, int]] = {
    0: (56, 18),  # azeroth (Eastern Kingdoms)
    1: (4, 32),   # kalimdor
}

LAND_HEIGHT_THRESHOLD_M = 0.5
SMALL_COMPONENT_LIMIT = 10

_MAIN_HEADER_AFTER_SCHEMA = struct.Struct("<9I2H7I")
_SECTION_HEADER = struct.Struct("<Q8I")
_FIELD_INFO = struct.Struct("<hh")
_FIELD_STORAGE_INFO = struct.Struct("<HH5I")


@dataclass(frozen=True, slots=True)
class Wdc5Header:
    """Parsed WDC5 DB2 file header.

    Attributes:
        magic: Four-character file magic (`WDC5`).
        version_num: Format version number.
        schema_string: Embedded DB2 schema identifier string.
        record_count: Total record count across all sections.
        field_count: Number of fields in the DB2 schema.
        record_size: Fixed size of each record in bytes.
        string_table_size: Combined string table size across sections.
        table_hash: DB2 table name hash.
        layout_hash: DB2 layout hash.
        min_id: Minimum record ID in the table.
        max_id: Maximum record ID in the table.
        locale: Locale mask stored in the DB2 header.
        flags: WDC5 table flags bitmask.
        id_index: Index of the ID column.
        total_field_count: Total field count including bitpacked columns.
        bitpacked_data_offset: Byte offset within each record where bitpacked fields begin.
        lookup_column_count: Number of relationship/lookup columns.
        field_storage_info_size: Size in bytes of the field storage descriptor array.
        common_data_size: Size in bytes of the common-value lookup block.
        pallet_data_size: Size in bytes of the pallet lookup block.
        section_count: Number of data sections in the file.
    """

    magic: str
    version_num: int
    schema_string: str
    record_count: int
    field_count: int
    record_size: int
    string_table_size: int
    table_hash: int
    layout_hash: int
    min_id: int
    max_id: int
    locale: int
    flags: int
    id_index: int
    total_field_count: int
    bitpacked_data_offset: int
    lookup_column_count: int
    field_storage_info_size: int
    common_data_size: int
    pallet_data_size: int
    section_count: int


@dataclass(frozen=True, slots=True)
class SectionHeader:
    """Parsed WDC5 section header.

    Attributes:
        tact_key_hash: Non-zero when the section is TACT-encrypted.
        file_offset: Byte offset of the section's record block in the decoded DB2.
        record_count: Number of records in this section.
        string_table_size: Size in bytes of this section's string table.
        offset_records_end: End offset for variable-length sparse records.
        id_list_size: Size in bytes of the explicit ID list (`flags & 0x4`).
        relationship_data_size: Size in bytes of the foreign-key relationship map.
        offset_map_id_count: Number of offset-map IDs.
        copy_table_count: Number of copy-table entries.
    """

    tact_key_hash: int
    file_offset: int
    record_count: int
    string_table_size: int
    offset_records_end: int
    id_list_size: int
    relationship_data_size: int
    offset_map_id_count: int
    copy_table_count: int


@dataclass(frozen=True, slots=True)
class FieldStorageInfo:
    """Parsed WDC5 field storage descriptor.

    Attributes:
        field_offset_bits: Bit offset of the field inside a record.
        field_size_bits: Bit width of the field inside a record.
        additional_data_size: Byte size of associated pallet or common data.
        storage_type: WDC5 storage encoding (`0` normal, `1` bitpacked, `2` common, `3` pallet, `4` pallet array, `5` signed bitpacked).
        val1: First encoding-specific parameter.
        val2: Second encoding-specific parameter.
        val3: Third encoding-specific parameter (e.g., array length for storage type `4`).
    """

    field_offset_bits: int
    field_size_bits: int
    additional_data_size: int
    storage_type: int
    val1: int
    val2: int
    val3: int


@dataclass(frozen=True, slots=True)
class MapRow:
    """Decoded `Map.db2` record (WDC5 layout `0xD43AFAC3`).

    Attributes:
        map_id: Unique map ID.
        directory: Internal directory name (`world/maps/<directory>/`).
        map_name: Localized display name (`MapName_lang`).
        map_type: Client map type (`1` terrain/ADT, `2` WMO/interior, `3` transport/sky).
        instance_type: Instance classification (`0` open world, `1` party, `2` raid, `3` PvP).
        expansion_id: Expansion ID (`0` Classic, etc.).
        parent_map_id: Parent map ID (`-1` if none).
        wdt_fdid: WDT FileDataID stored in the DB2 (`0` if none).
    """

    map_id: int
    directory: str
    map_name: str
    map_type: int
    instance_type: int
    expansion_id: int
    parent_map_id: int
    wdt_fdid: int


@dataclass(frozen=True, slots=True)
class UiMapRow:
    """Decoded `UiMap.db2` record (WDC5 layout `0xDB51D55F`).

    Attributes:
        ui_map_id: Unique `UiMapID`.
        name: Localized UI map name.
        parent_ui_map_id: Direct parent `UiMapID` (`0` for root).
        flags: UI map flags.
        system: UI map system ID.
        ui_map_type: UI map type (`1` cosmic/world, `2` continent, `3` zone, `6` micro/BG).
    """

    ui_map_id: int
    name: str
    parent_ui_map_id: int
    flags: int
    system: int
    ui_map_type: int


@dataclass(frozen=True, slots=True)
class UiMapAssignmentRow:
    """Decoded `UiMapAssignment.db2` record (WDC5 layout `0xC9CC8DFB`).

    Attributes:
        assignment_id: Unique assignment ID.
        ui_map_id: Referenced `UiMapID`.
        map_id_or_parent: Map ID or parent assignment reference stored in field 6.
        area_id: Area ID stored in field 7.
        ui_min: Normalized `(x, y)` minimum UI bounds.
        ui_max: Normalized `(x, y)` maximum UI bounds.
        region: Six-float world bounding box `(min_x, min_y, min_z, max_x, max_y, max_z)`.
    """

    assignment_id: int
    ui_map_id: int
    map_id_or_parent: int
    area_id: int
    ui_min: tuple[float, float]
    ui_max: tuple[float, float]
    region: tuple[float, float, float, float, float, float]


@dataclass(frozen=True, slots=True)
class WdtFootprint:
    """Summary of a parsed WDT `MAID` grid.

    Attributes:
        wdt_fdid: FileDataID of the WDT file.
        adt_count: Number of populated ADT slots in `MAID` (`root_adt != 0` or `minimap_texture != 0`).
        root_adt_count: Number of slots with a non-zero `root_adt`.
        min_x: Minimum populated ADT column (`None` if empty).
        max_x: Maximum populated ADT column (`None` if empty).
        min_y: Minimum populated ADT row (`None` if empty).
        max_y: Maximum populated ADT row (`None` if empty).
        encrypted: True when the WDT BLTE stream itself is encrypted.
        error: Optional error message if reading/parsing failed.
    """

    wdt_fdid: int
    adt_count: int
    root_adt_count: int
    min_x: int | None
    max_x: int | None
    min_y: int | None
    max_y: int | None
    encrypted: bool = False
    error: str | None = None

    def format_footprint(self) -> str:
        """Format the inclusive ADT bounding box as `min_x..max_x, min_y..max_y`.

        Returns:
            Human-readable footprint string, or status label if empty/errored.
        """
        if self.encrypted:
            return "<ENCRYPTED_WDT>"
        if self.error is not None:
            return f"<ERR: {self.error}>"
        if self.min_x is None or self.max_x is None or self.min_y is None or self.max_y is None:
            return "<empty>"
        return f"{self.min_x}..{self.max_x}, {self.min_y}..{self.max_y}"


def decode_blte_partial(raw_blte: bytes) -> tuple[bytes, list[tuple[int, str, int, int]]]:
    """Decode a BLTE stream while zero-filling encrypted (`E`) blocks.

    In multi-section WDC5 DB2 files, unencrypted sections reside in plain/zlib BLTE blocks while encrypted sections
    use mode `E`. Replacing mode `E` blocks with zero bytes of `logicalSize` preserves exact section file offsets.

    Args:
        raw_blte: Raw BLTE-framed bytes read from a CASC archive.

    Returns:
        Tuple of `(decoded_bytes, block_metadata)` where `block_metadata` lists `(index, mode, raw_size, logical_size)`.

    Raises:
        FormatError: If the BLTE header or block table is malformed or uses an unsupported compression mode.
    """
    view = memoryview(raw_blte)
    if len(view) < 8 or bytes(view[:4]) != BLTE_MAGIC:
        raise FormatError("Stream does not start with BLTE magic")

    header_size = int.from_bytes(view[4:8], "big")
    if header_size == 0:
        if len(view) < 9:
            raise FormatError("Single-block BLTE stream is truncated")
        mode = chr(view[8])
        payload = view[9:]
        if mode == "N":
            return bytes(payload), [(0, mode, len(payload) + 1, len(payload))]
        if mode == "Z":
            out = zlib.decompress(payload)
            return out, [(0, mode, len(payload) + 1, len(out))]
        raise FormatError(f"Unsupported single-block BLTE mode {mode!r}")

    block_count = int.from_bytes(view[9:12], "big")
    if header_size != 12 + 24 * block_count or header_size > len(view):
        raise FormatError(f"Unexpected BLTE header_size={header_size} for block_count={block_count}")

    pos = header_size
    chunks: list[bytes] = []
    meta: list[tuple[int, str, int, int]] = []
    for idx in range(block_count):
        entry = 12 + idx * 24
        raw_size = int.from_bytes(view[entry : entry + 4], "big")
        logical_size = int.from_bytes(view[entry + 4 : entry + 8], "big")
        end = pos + raw_size
        if raw_size < 1 or end > len(view):
            raise FormatError(f"BLTE block {idx} runs past stream end")
        block = view[pos:end]
        mode = chr(block[0])
        meta.append((idx, mode, raw_size, logical_size))
        if mode == "N":
            chunks.append(bytes(block[1:]))
        elif mode == "Z":
            chunks.append(zlib.decompress(block[1:]))
        elif mode == "E":
            chunks.append(b"\x00" * logical_size)
        else:
            raise FormatError(f"Unsupported BLTE block mode {mode!r} at block {idx}")
        pos = end
    return b"".join(chunks), meta


def read_fdid_partial_db2(storage: CascStorage, fdid: int) -> tuple[bytes, list[tuple[int, str, int, int]]]:
    """Read a DB2 file from local CASC storage across all locale variants, tolerating encrypted BLTE tail blocks.

    Args:
        storage: Open `CascStorage` instance.
        fdid: FileDataID of the DB2 file.

    Returns:
        Tuple of `(decoded_bytes, blte_block_metadata)`.

    Raises:
        MissingFileError: If no local archive entry exists for `fdid`.
    """
    ekeys = storage.locate_local_fdids([fdid])
    ekey = ekeys.get(fdid)
    if ekey is None:
        raise MissingFileError(f"FileDataID {fdid} is not present in local CASC indices")
    location = storage._index.find(ekey)  # noqa: SLF001
    if location is None:
        raise MissingFileError(f"Encoding key {ekey.hex()} for FDID {fdid} is not in local indices")
    raw_blte = storage._archives.read(location)  # noqa: SLF001
    return decode_blte_partial(raw_blte)


def parse_wdc5_header(data: bytes) -> Wdc5Header:
    """Parse the main WDC5 header from DB2 bytes.

    Args:
        data: Decoded DB2 file bytes.

    Returns:
        Parsed `Wdc5Header` instance.

    Raises:
        ValueError: If the magic is not `WDC5`.
    """
    magic = data[:4].decode("ascii", errors="replace")
    if magic != "WDC5":
        raise ValueError(f"Expected WDC5 magic, got {magic!r}")
    (version_num,) = struct.unpack_from("<I", data, 4)
    schema_string = data[8:136].split(b"\x00", 1)[0].decode("ascii", errors="replace")
    vals = _MAIN_HEADER_AFTER_SCHEMA.unpack_from(data, 136)
    return Wdc5Header(
        magic=magic,
        version_num=version_num,
        schema_string=schema_string,
        record_count=vals[0],
        field_count=vals[1],
        record_size=vals[2],
        string_table_size=vals[3],
        table_hash=vals[4],
        layout_hash=vals[5],
        min_id=vals[6],
        max_id=vals[7],
        locale=vals[8],
        flags=vals[9],
        id_index=vals[10],
        total_field_count=vals[11],
        bitpacked_data_offset=vals[12],
        lookup_column_count=vals[13],
        field_storage_info_size=vals[14],
        common_data_size=vals[15],
        pallet_data_size=vals[16],
        section_count=vals[17],
    )


def _parse_wdc5_layout(
    data: bytes,
) -> tuple[Wdc5Header, list[SectionHeader], list[FieldStorageInfo], dict[int, bytes]]:
    """Parse WDC5 header, section headers, field storage info, and pallets.

    Args:
        data: Decoded DB2 bytes.

    Returns:
        Tuple of `(header, sections, field_storage_infos, pallets_by_col)`.
    """
    header = parse_wdc5_header(data)
    offset = 136 + _MAIN_HEADER_AFTER_SCHEMA.size
    sections: list[SectionHeader] = []
    for _ in range(header.section_count):
        sections.append(SectionHeader(*_SECTION_HEADER.unpack_from(data, offset)))
        offset += _SECTION_HEADER.size

    offset += header.field_count * _FIELD_INFO.size
    fsi_count = header.field_storage_info_size // _FIELD_STORAGE_INFO.size
    fsis = [
        FieldStorageInfo(*_FIELD_STORAGE_INFO.unpack_from(data, offset + i * _FIELD_STORAGE_INFO.size))
        for i in range(fsi_count)
    ]
    offset += header.field_storage_info_size + header.common_data_size

    pallets: dict[int, bytes] = {}
    for col_idx, fsi in enumerate(fsis):
        if fsi.storage_type in (3, 4):
            pallets[col_idx] = data[offset : offset + fsi.additional_data_size]
            offset += fsi.additional_data_size
    return header, sections, fsis, pallets


def _read_bits(record_bytes: bytes, bit_offset: int, bit_size: int, *, signed: bool = False) -> int:
    """Extract an integer bitfield from a little-endian record buffer.

    Args:
        record_bytes: Raw bytes of a single DB2 record.
        bit_offset: Starting bit offset from the start of the record.
        bit_size: Number of bits to read.
        signed: Whether to sign-extend the extracted value.

    Returns:
        Extracted integer value.
    """
    if bit_size <= 0:
        return 0
    value = int.from_bytes(record_bytes, "little")
    raw = (value >> bit_offset) & ((1 << bit_size) - 1)
    if signed and (raw & (1 << (bit_size - 1))):
        raw -= 1 << bit_size
    return raw


def _read_field_int(
    record_bytes: bytes,
    fsis: list[FieldStorageInfo],
    pallets: dict[int, bytes],
    col: int,
    *,
    signed_pallet: bool = True,
) -> int:
    """Decode a scalar integer field from a WDC5 record using its storage descriptor.

    Args:
        record_bytes: Raw bytes of the record.
        fsis: Parsed field storage descriptors.
        pallets: Pallet buffers keyed by column index.
        col: Column index to decode.
        signed_pallet: Whether pallet entries are signed 32-bit integers.

    Returns:
        Decoded integer value.
    """
    fsi = fsis[col]
    if fsi.storage_type == 2:
        return 0
    raw = _read_bits(record_bytes, fsi.field_offset_bits, fsi.field_size_bits, signed=(fsi.storage_type == 5))
    if fsi.storage_type == 3:
        fmt = "<i" if signed_pallet else "<I"
        return struct.unpack_from(fmt, pallets[col], raw * 4)[0]
    return raw


def _read_inline_string_multisection(
    data: bytes,
    header: Wdc5Header,
    sec: SectionHeader,
    global_rec_offset: int,
    rec_idx: int,
    field_byte_offset: int,
    stored_offset: int,
) -> str:
    """Resolve an inline WDC5 string offset supporting multi-section DB2 string tables.

    In multi-section WDC5 files, inline string offsets are encoded relative to a virtual contiguous record block of
    size `header.record_count * header.record_size`. Subtracting that virtual base yields the offset inside the
    current section's string table.

    Args:
        data: Decoded DB2 file bytes.
        header: Parsed `Wdc5Header`.
        sec: Current `SectionHeader`.
        global_rec_offset: Cumulative record count preceding the current section.
        rec_idx: Zero-based record index inside `sec`.
        field_byte_offset: Byte offset of the string pointer within the record.
        stored_offset: Unsigned 32-bit offset stored in the record.

    Returns:
        Decoded UTF-8 string, or empty string when `stored_offset == 0`.
    """
    if stored_offset == 0:
        return ""
    virtual_str_offset = (
        (global_rec_offset + rec_idx) * header.record_size + field_byte_offset + stored_offset
    ) - (header.record_count * header.record_size)
    pos = sec.file_offset + sec.record_count * header.record_size + virtual_str_offset
    if pos < 0 or pos >= len(data):
        return f"<invalid_str_offset:{stored_offset}>"
    end = data.index(b"\x00", pos)
    return data[pos:end].decode("utf-8", errors="replace")


def parse_map_db2(data: bytes) -> tuple[Wdc5Header, list[SectionHeader], list[MapRow], list[int]]:
    """Parse unencrypted sections of `Map.db2` (WDC5 layout `0xD43AFAC3`).

    Args:
        data: Partially or fully decoded `Map.db2` bytes.

    Returns:
        Tuple of `(header, sections, decoded_rows, encrypted_section_indices)`.
    """
    header, sections, fsis, pallets = _parse_wdc5_layout(data)
    rows: list[MapRow] = []
    encrypted_sections: list[int] = []
    global_offset = 0

    for sec_idx, sec in enumerate(sections):
        if sec.tact_key_hash != 0:
            encrypted_sections.append(sec_idx)
            global_offset += sec.record_count
            continue

        str_base = sec.file_offset + sec.record_count * header.record_size
        id_list_offset = str_base + sec.string_table_size
        ids = struct.unpack_from(f"<{sec.record_count}I", data, id_list_offset)

        for rec_idx in range(sec.record_count):
            rec_start = sec.file_offset + rec_idx * header.record_size
            rb = data[rec_start : rec_start + header.record_size]
            dir_off, name_off = struct.unpack_from("<2I", rb, 0)
            directory = _read_inline_string_multisection(data, header, sec, global_offset, rec_idx, 0, dir_off)
            map_name = _read_inline_string_multisection(data, header, sec, global_offset, rec_idx, 4, name_off)
            rows.append(
                MapRow(
                    map_id=ids[rec_idx],
                    directory=directory,
                    map_name=map_name,
                    map_type=_read_field_int(rb, fsis, pallets, 7, signed_pallet=False),
                    instance_type=_read_field_int(rb, fsis, pallets, 8, signed_pallet=False),
                    expansion_id=_read_field_int(rb, fsis, pallets, 9, signed_pallet=False),
                    parent_map_id=_read_field_int(rb, fsis, pallets, 17, signed_pallet=True),
                    wdt_fdid=_read_field_int(rb, fsis, pallets, 21, signed_pallet=False),
                )
            )
        global_offset += sec.record_count

    return header, sections, rows, encrypted_sections


def parse_uimap_db2(data: bytes) -> tuple[Wdc5Header, list[UiMapRow]]:
    """Parse `UiMap.db2` (WDC5 layout `0xDB51D55F`).

    Args:
        data: Decoded `UiMap.db2` bytes.

    Returns:
        Tuple of `(header, rows)`.

    Raises:
        ValueError: If any section is encrypted.
    """
    header, sections, fsis, pallets = _parse_wdc5_layout(data)
    rows: list[UiMapRow] = []
    global_offset = 0
    for sec_idx, sec in enumerate(sections):
        if sec.tact_key_hash != 0:
            raise ValueError(f"UiMap.db2 section {sec_idx} is encrypted")
        for rec_idx in range(sec.record_count):
            rec_start = sec.file_offset + rec_idx * header.record_size
            rb = data[rec_start : rec_start + header.record_size]
            name_off = struct.unpack_from("<I", rb, 0)[0]
            name = _read_inline_string_multisection(data, header, sec, global_offset, rec_idx, 0, name_off)
            rows.append(
                UiMapRow(
                    ui_map_id=_read_field_int(rb, fsis, pallets, 1, signed_pallet=False),
                    name=name,
                    parent_ui_map_id=_read_field_int(rb, fsis, pallets, 2, signed_pallet=False),
                    flags=_read_field_int(rb, fsis, pallets, 3, signed_pallet=False),
                    system=_read_field_int(rb, fsis, pallets, 4, signed_pallet=False),
                    ui_map_type=_read_field_int(rb, fsis, pallets, 5, signed_pallet=False),
                )
            )
        global_offset += sec.record_count
    return header, rows


def parse_uimap_assignment_db2(data: bytes) -> tuple[Wdc5Header, list[UiMapAssignmentRow]]:
    """Parse `UiMapAssignment.db2` (WDC5 layout `0xC9CC8DFB`).

    Args:
        data: Decoded `UiMapAssignment.db2` bytes.

    Returns:
        Tuple of `(header, rows)`.

    Raises:
        ValueError: If any section is encrypted.
    """
    header, sections, fsis, pallets = _parse_wdc5_layout(data)
    rows: list[UiMapAssignmentRow] = []
    for sec_idx, sec in enumerate(sections):
        if sec.tact_key_hash != 0:
            raise ValueError(f"UiMapAssignment.db2 section {sec_idx} is encrypted")
        for rec_idx in range(sec.record_count):
            rec_start = sec.file_offset + rec_idx * header.record_size
            rb = data[rec_start : rec_start + header.record_size]
            ui_min = struct.unpack_from("<2f", rb, 0)
            ui_max = struct.unpack_from("<2f", rb, 8)
            region = struct.unpack_from("<6f", rb, 16)
            rows.append(
                UiMapAssignmentRow(
                    assignment_id=_read_field_int(rb, fsis, pallets, 3, signed_pallet=False),
                    ui_map_id=_read_field_int(rb, fsis, pallets, 4, signed_pallet=False),
                    map_id_or_parent=_read_field_int(rb, fsis, pallets, 6, signed_pallet=True),
                    area_id=_read_field_int(rb, fsis, pallets, 7, signed_pallet=False),
                    ui_min=(ui_min[0], ui_min[1]),
                    ui_max=(ui_max[0], ui_max[1]),
                    region=(region[0], region[1], region[2], region[3], region[4], region[5]),
                )
            )
    return header, rows


def parse_areatable_names(data: bytes) -> dict[int, tuple[str, str]]:
    """Parse `AreaID -> (ZoneName, AreaName_lang)` from unencrypted sections of `AreaTable.db2`.

    Args:
        data: Partially or fully decoded `AreaTable.db2` bytes.

    Returns:
        Dictionary mapping `AreaID` to `(internal_zone_name, display_name)`.
    """
    header, sections, _, _ = _parse_wdc5_layout(data)
    result: dict[int, tuple[str, str]] = {}
    global_offset = 0
    for sec in sections:
        if sec.tact_key_hash != 0:
            global_offset += sec.record_count
            continue
        str_base = sec.file_offset + sec.record_count * header.record_size
        ids = struct.unpack_from(f"<{sec.record_count}I", data, str_base + sec.string_table_size)
        for rec_idx in range(sec.record_count):
            rec_start = sec.file_offset + rec_idx * header.record_size
            rb = data[rec_start : rec_start + header.record_size]
            z_off, n_off = struct.unpack_from("<2I", rb, 0)
            zone = _read_inline_string_multisection(data, header, sec, global_offset, rec_idx, 0, z_off)
            name = _read_inline_string_multisection(data, header, sec, global_offset, rec_idx, 4, n_off)
            result[ids[rec_idx]] = (zone, name)
        global_offset += sec.record_count
    return result


def inspect_wdt_maid(storage: CascStorage, wdt_fdid: int) -> tuple[WdtFootprint, list[MapFileDataIDs | None]]:
    """Read a WDT from CASC and summarize its populated `MAID` ADT footprint.

    Args:
        storage: Open `CascStorage` instance.
        wdt_fdid: FileDataID of the WDT file.

    Returns:
        Tuple of `(WdtFootprint, maid_records)`.
    """
    try:
        raw_wdt = storage.read_fdid(wdt_fdid)
    except EncryptedBlockError:
        return WdtFootprint(wdt_fdid, 0, 0, None, None, None, None, encrypted=True), []
    except Exception as exc:
        return WdtFootprint(wdt_fdid, 0, 0, None, None, None, None, error=str(exc)), []

    try:
        records = parse_maid(raw_wdt)
    except FormatError as exc:
        return WdtFootprint(wdt_fdid, 0, 0, None, None, None, None, error=str(exc)), []

    coords: list[tuple[int, int]] = []
    root_count = 0
    for idx, rec in enumerate(records):
        if rec is None:
            continue
        if rec.root_adt != 0:
            root_count += 1
        if rec.root_adt != 0 or rec.minimap_texture != 0:
            coords.append((idx % GRID_SIZE, idx // GRID_SIZE))

    if not coords:
        return WdtFootprint(wdt_fdid, 0, root_count, None, None, None, None), records
    xs = [x for x, _ in coords]
    ys = [y for _, y in coords]
    return WdtFootprint(wdt_fdid, len(coords), root_count, min(xs), max(xs), min(ys), max(ys)), records


def adt_terrain_summary(adt_bytes: bytes) -> tuple[float, float, Counter[int]]:
    """Compute min/max terrain height and MCNK AreaID counts for one root ADT.

    Args:
        adt_bytes: Raw root ADT bytes.

    Returns:
        Tuple of `(min_z, max_z, area_id_counts)`.
    """
    min_z = 1e9
    max_z = -1e9
    areas: Counter[int] = Counter()
    for chunk_id, payload in iter_chunks(adt_bytes):
        if chunk_id != "MCNK":
            continue
        area_id = struct.unpack_from("<I", payload, 0x34)[0]
        areas[area_id] += 1
        pz = struct.unpack_from("<f", payload, 0x70)[0]
        pos = 128
        while pos + 8 <= len(payload):
            sub_id = bytes(payload[pos : pos + 4])[::-1].decode("ascii", errors="replace")
            sub_size = struct.unpack_from("<I", payload, pos + 4)[0]
            if sub_id == "MCVT":
                heights = struct.unpack_from("<145f", payload, pos + 8)
                min_z = min(min_z, pz + min(heights))
                max_z = max(max_z, pz + max(heights))
                break
            pos += 8 + sub_size
    return min_z, max_z, areas


def connected_components_8(coords: set[tuple[int, int]]) -> list[list[tuple[int, int]]]:
    """Group `(x, y)` grid coordinates into 8-connected components.

    Args:
        coords: Set of occupied `(adt_x, adt_y)` coordinates.

    Returns:
        Sorted list of components (each sorted by `(x, y)`), ordered by ascending component size.
    """
    visited: set[tuple[int, int]] = set()
    components: list[list[tuple[int, int]]] = []
    for start in sorted(coords):
        if start in visited:
            continue
        queue = deque([start])
        visited.add(start)
        comp: list[tuple[int, int]] = []
        while queue:
            cx, cy = queue.popleft()
            comp.append((cx, cy))
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    nb = (cx + dx, cy + dy)
                    if nb in coords and nb not in visited:
                        visited.add(nb)
                        queue.append(nb)
        components.append(sorted(comp))
    components.sort(key=len)
    return components


def analyze_continent_islands(
    storage: CascStorage,
    map_id: int,
    map_name: str,
    wdt_fdid: int,
    area_names: dict[int, tuple[str, str]],
) -> None:
    """Analyze 8-connected components on `azeroth` (`0`) or `kalimdor` (`1`) for isolated/debug islands.

    Reports both MAID-occupancy components and above-sea-level (`max_z > 0.5m`) land components, printing
    every small component (`<= 10` ADTs) with `(adt_x, adt_y)`, `(world_x, world_y)`, height range, and AreaIDs.

    Args:
        storage: Open `CascStorage` instance.
        map_id: Map ID (`0` or `1`).
        map_name: Display/directory name of the map.
        wdt_fdid: WDT FileDataID.
        area_names: Mapping of `AreaID` to `(zone, name)` from `AreaTable.db2`.
    """
    world_off_x, world_off_y = WORLD_OFFSETS[map_id]
    footprint, records = inspect_wdt_maid(storage, wdt_fdid)
    maid_coords = {
        (idx % GRID_SIZE, idx // GRID_SIZE)
        for idx, rec in enumerate(records)
        if rec is not None and rec.root_adt != 0
    }
    maid_comps = connected_components_8(maid_coords)

    print(
        f"\n=== ISLAND DETECTION: map_id={map_id} ({map_name}) | "
        f"world_offset=(+{world_off_x}, +{world_off_y}) | MAID root ADTs={len(maid_coords)} "
        f"({footprint.format_footprint()}) ==="
    )
    print(f"MAID 8-connected components: {len(maid_comps)}")
    for idx, comp in enumerate(maid_comps):
        xs = [x for x, _ in comp]
        ys = [y for _, y in comp]
        print(
            f"  [MAID comp {idx}] size={len(comp):3d} | "
            f"adt_bbox=({min(xs)}..{max(xs)}, {min(ys)}..{max(ys)}) | "
            f"world_bbox=({min(xs)+world_off_x}..{max(xs)+world_off_x}, "
            f"{min(ys)+world_off_y}..{max(ys)+world_off_y})"
        )

    root_fdids = [records[maid_index(x, y)].root_adt for x, y in maid_coords]  # type: ignore[union-attr]
    ekeys = storage.locate_local_fdids(root_fdids)

    land_coords: set[tuple[int, int]] = set()
    summaries: dict[tuple[int, int], tuple[float, float, Counter[int]]] = {}
    for x, y in sorted(maid_coords):
        rec = records[maid_index(x, y)]
        assert rec is not None
        ekey = ekeys.get(rec.root_adt)
        if ekey is None:
            continue
        summary = adt_terrain_summary(storage.read_ekey(ekey))
        summaries[(x, y)] = summary
        if summary[1] > LAND_HEIGHT_THRESHOLD_M:
            land_coords.add((x, y))

    land_comps = connected_components_8(land_coords)
    print(
        f"Land-above-{LAND_HEIGHT_THRESHOLD_M}m ADTs: {len(land_coords)} "
        f"(underwater-only: {len(maid_coords) - len(land_coords)}) | "
        f"8-connected land components: {len(land_comps)}"
    )
    for idx, comp in enumerate(land_comps):
        xs = [x for x, _ in comp]
        ys = [y for _, y in comp]
        print(
            f"  [Land comp {idx}] size={len(comp):3d} | "
            f"adt_bbox=({min(xs)}..{max(xs)}, {min(ys)}..{max(ys)}) | "
            f"world_bbox=({min(xs)+world_off_x}..{max(xs)+world_off_x}, "
            f"{min(ys)+world_off_y}..{max(ys)+world_off_y})"
        )

    small_maid = [c for c in maid_comps if len(c) <= SMALL_COMPONENT_LIMIT]
    if small_maid:
        print(f"  Small MAID components (<= {SMALL_COMPONENT_LIMIT} ADTs):")
        for comp in small_maid:
            for x, y in comp:
                min_z, max_z, areas = summaries.get((x, y), (0.0, 0.0, Counter()))
                area_desc = ", ".join(
                    f"{aid}:{area_names.get(aid, ('?', '?'))[0]}" for aid, _ in areas.most_common(3)
                )
                print(
                    f"    MAID adt=({x:2d},{y:2d}) world=({x+world_off_x:3d},{y+world_off_y:3d}) "
                    f"z=[{min_z:6.1f}, {max_z:6.1f}] areas=[{area_desc}]"
                )

    small_land = [c for c in land_comps if len(c) <= SMALL_COMPONENT_LIMIT]
    if small_land:
        print(f"  Small Land components (<= {SMALL_COMPONENT_LIMIT} ADTs):")
        for comp in small_land:
            for x, y in comp:
                min_z, max_z, areas = summaries[(x, y)]
                area_desc = ", ".join(
                    f"{aid}:{area_names.get(aid, ('?', '?'))[0]}" for aid, _ in areas.most_common(3)
                )
                print(
                    f"    LAND adt=({x:2d},{y:2d}) world=({x+world_off_x:3d},{y+world_off_y:3d}) "
                    f"z=[{min_z:6.1f}, {max_z:6.1f}] areas=[{area_desc}]"
                )


def resolve_fdids(listfile_path: Path | None) -> tuple[dict[str, int], Listfile | None]:
    """Load target DB2 FileDataIDs and WDT listfile entries if a listfile CSV is provided.

    Args:
        listfile_path: Optional path to `community-listfile.csv`.

    Returns:
        Tuple of `(db2_fdids, wdt_listfile)`.
    """
    db2_fdids = {
        MAP_DB2_PATH: STANDARD_MAP_DB2_FDID,
        UIMAP_DB2_PATH: STANDARD_UIMAP_DB2_FDID,
        UIMAP_ASSIGNMENT_DB2_PATH: STANDARD_UIMAP_ASSIGNMENT_DB2_FDID,
        AREATABLE_DB2_PATH: STANDARD_AREATABLE_DB2_FDID,
    }
    if listfile_path is None:
        return db2_fdids, None

    wanted_db2 = set(db2_fdids.keys())
    lf = Listfile.load(
        listfile_path,
        path_filter=lambda p: (
            p in wanted_db2
            or (
                p.startswith("world/maps/")
                and p.endswith(".wdt")
                and not p.endswith(("_fogs.wdt", "_lgt.wdt", "_mpv.wdt", "_occ.wdt"))
            )
        ),
    )
    for path in wanted_db2:
        fdid = lf.fdid_of(path)
        if fdid is not None:
            db2_fdids[path] = fdid
    return db2_fdids, lf


def main() -> None:
    """CLI entry point for probing WoW Forever maps, UiMaps, WDTs, and isolated islands."""
    parser = argparse.ArgumentParser(description="Probe Map.db2, UiMap.db2, WDT MAIDs, and islands in WoW Forever.")
    parser.add_argument("wow_root", type=Path, help="Path to WoW install root")
    parser.add_argument("--product", default="wowf", help="Product code (default: wowf)")
    parser.add_argument("--listfile", type=Path, default=None, help="Optional community-listfile.csv")
    args = parser.parse_args()

    db2_fdids, wdt_lf = resolve_fdids(args.listfile)

    with CascStorage(args.wow_root, args.product) as storage:
        print(f"Build: {storage.build} | Product: {args.product}")

        map_raw, map_blte = read_fdid_partial_db2(storage, db2_fdids[MAP_DB2_PATH])
        map_header, map_secs, map_rows, enc_secs = parse_map_db2(map_raw)
        print(
            f"\n=== Map.db2 (FDID {db2_fdids[MAP_DB2_PATH]}) ===\n"
            f"BLTE blocks: {map_blte}\n"
            f"WDC5: schema={map_header.schema_string!r} layout={map_header.layout_hash:#010x} "
            f"total_records={map_header.record_count} (unencrypted_parsed={len(map_rows)}, "
            f"encrypted_sections={enc_secs}) flags={map_header.flags:#x} min_id={map_header.min_id} "
            f"max_id={map_header.max_id}"
        )
        for idx, sec in enumerate(map_secs):
            print(
                f"  Section[{idx}]: records={sec.record_count} tact_key={sec.tact_key_hash:#x} "
                f"str_size={sec.string_table_size}"
            )

        print("\n=== Maps with InstanceType == 0 or readable WDT (>= 1 ADT in MAID) or ID >= 2000 ===")
        print(
            f"{'ID':>5} | {'Directory':<22} | {'Type':<9} | {'WdtFDID':>7} | {'ADTs':>4} | "
            f"{'Footprint (x, y)':<22} | MapName"
        )
        print("-" * 120)

        seen_wdt_fdids: set[int] = set()
        for row in sorted(map_rows, key=lambda r: r.map_id):
            lf_wdt = (
                wdt_lf.fdid_of(f"world/maps/{row.directory}/{row.directory}.wdt")
                if wdt_lf is not None and row.directory
                else None
            )
            wdt_fdid = row.wdt_fdid or lf_wdt or 0
            fp: WdtFootprint | None = None
            if wdt_fdid:
                seen_wdt_fdids.add(wdt_fdid)
                fp, _ = inspect_wdt_maid(storage, wdt_fdid)

            has_adts = fp is not None and fp.adt_count >= 1
            if row.instance_type == 0 or has_adts or row.map_id >= 2000:
                inst_label = f"{row.instance_type}:{INSTANCE_TYPE_NAMES.get(row.instance_type, '?')}"
                adts_str = str(fp.adt_count) if fp is not None else "0"
                fp_str = fp.format_footprint() if fp is not None else "<no_wdt>"
                print(
                    f"{row.map_id:>5} | {row.directory:<22} | {inst_label:<9} | {wdt_fdid:>7} | "
                    f"{adts_str:>4} | {fp_str:<22} | {row.map_name}"
                )

        if wdt_lf is not None:
            local_wdt_ekeys = storage.locate_local_fdids(wdt_lf._fdid_by_path.values())  # noqa: SLF001
            extra_wdts = [
                (fdid, path)
                for path, fdid in sorted(wdt_lf._fdid_by_path.items())  # noqa: SLF001
                if path.endswith(".wdt") and fdid in local_wdt_ekeys and fdid not in seen_wdt_fdids
            ]
            if extra_wdts:
                print(f"\n=== Additional local WDTs in CASC not linked in unencrypted Map.db2 ({len(extra_wdts)}) ===")
                for fdid, path in extra_wdts:
                    fp, _ = inspect_wdt_maid(storage, fdid)
                    print(f"  {fdid:>7} | {path:<48} | ADTs={fp.adt_count:>4} | {fp.format_footprint()}")

        # UiMap & UiMapAssignment
        print(f"\n=== UiMap.db2 (FDID {db2_fdids[UIMAP_DB2_PATH]}) ===")
        uimap_raw, _ = read_fdid_partial_db2(storage, db2_fdids[UIMAP_DB2_PATH])
        uimap_hdr, uimap_rows = parse_uimap_db2(uimap_raw)
        print(
            f"WDC5: schema={uimap_hdr.schema_string!r} layout={uimap_hdr.layout_hash:#010x} "
            f"records={len(uimap_rows)} (unencrypted)"
        )
        print("Direct children of Azeroth (parentUiMapID == 947):")
        for urow in uimap_rows:
            if urow.parent_ui_map_id == 947:
                print(
                    f"  UiMapID={urow.ui_map_id:>4} | type={urow.ui_map_type} | "
                    f"flags={urow.flags:#x} | name={urow.name}"
                )
        print("New Forever UiMap entries (UiMapID >= 2000):")
        for urow in uimap_rows:
            if urow.ui_map_id >= 2000:
                print(
                    f"  UiMapID={urow.ui_map_id:>4} | parent={urow.parent_ui_map_id:>4} | "
                    f"type={urow.ui_map_type} | name={urow.name}"
                )

        print(f"\n=== UiMapAssignment.db2 (FDID {db2_fdids[UIMAP_ASSIGNMENT_DB2_PATH]}) ===")
        assign_raw, _ = read_fdid_partial_db2(storage, db2_fdids[UIMAP_ASSIGNMENT_DB2_PATH])
        assign_hdr, assign_rows = parse_uimap_assignment_db2(assign_raw)
        print(
            f"WDC5: schema={assign_hdr.schema_string!r} layout={assign_hdr.layout_hash:#010x} "
            f"records={len(assign_rows)} (unencrypted)"
        )
        for arow in assign_rows:
            if arow.ui_map_id in (947, 1414, 1415) or arow.ui_map_id >= 2000:
                print(
                    f"  id={arow.assignment_id:>5} | uimap={arow.ui_map_id:>4} | "
                    f"f6={arow.map_id_or_parent:>5} | area={arow.area_id:>5} | "
                    f"ui=[{arow.ui_min[0]:.3f}..{arow.ui_max[0]:.3f}, "
                    f"{arow.ui_min[1]:.3f}..{arow.ui_max[1]:.3f}] | "
                    f"reg=({arow.region[0]:.1f}, {arow.region[1]:.1f})..({arow.region[3]:.1f}, {arow.region[4]:.1f})"
                )

        area_raw, _ = read_fdid_partial_db2(storage, db2_fdids[AREATABLE_DB2_PATH])
        area_names = parse_areatable_names(area_raw)

        for cid, cname, wdt_fdid in ((0, "azeroth", 775971), (1, "kalimdor", 782779)):
            analyze_continent_islands(storage, cid, cname, wdt_fdid, area_names)


if __name__ == "__main__":
    main()
