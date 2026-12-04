"""Read-only probe of `dbfilesclient/liquidtype.db2` (WDC5) in the local CASC storage.

Usage:
    uv run --project importer python .me/research/liquid-types/scripts/probe_liquid_type.py \
        "G:/BattleNet/World of Warcraft" [--listfile path/to/community-listfile.csv]
"""

from __future__ import annotations

import argparse
import struct
from dataclasses import dataclass
from pathlib import Path

from wowread.listfile import Listfile
from wowread.storage import CascStorage

STANDARD_LIQUID_TYPE_FDID = 1371380
LIQUID_TYPE_PATH = "dbfilesclient/liquidtype.db2"

SOUND_BANK_NAMES: dict[int, str] = {
    0: "Water",
    1: "Ocean",
    2: "Magma",
    3: "Slime",
}

TARGET_IDS: list[int] = [
    5,
    7,
    1240,
    1250,
    1267,
    1268,
    1269,
    1284,
    1288,
    1297,
    1306,
    1313,
    1319,
    1320,
    1324,
    1325,
    1337,
    1338,
    1339,
    1340,
    1343,
    1345,
    1347,
    1348,
    1349,
]

_MAIN_HEADER_AFTER_SCHEMA = struct.Struct("<9I2H7I")
_SECTION_HEADER = struct.Struct("<Q8I")
_FIELD_INFO = struct.Struct("<hh")
_FIELD_STORAGE_INFO = struct.Struct("<HH5I")


@dataclass(frozen=True, slots=True)
class Wdc5Header:
    """Parsed WDC5 DB2 file header."""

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
    """Parsed WDC5 section header."""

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
    """Parsed WDC5 field storage descriptor."""

    field_offset_bits: int
    field_size_bits: int
    additional_data_size: int
    storage_type: int
    val1: int
    val2: int
    val3: int


@dataclass(frozen=True, slots=True)
class LiquidTypeRow:
    """Decoded `LiquidType.db2` record matching layout `0xD1ECEEC9`."""

    liquid_id: int
    name: str
    textures: tuple[str, ...]
    flags: int
    sound_bank: int
    sound_id: int
    spell_id: int
    max_darken_depth: float
    fog_darken_intensity: float
    amb_darken_intensity: float
    dir_darken_intensity: float
    light_id: int
    particle_scale: float
    particle_movement: int
    particle_tex_slots: int
    material_id: int
    minimap_static_col: int
    frame_count_texture: tuple[int, ...]
    colors: tuple[int, int, int]
    ints: tuple[int, ...]


def _read_bits(record_bytes: bytes, bit_offset: int, bit_size: int, *, signed: bool = False) -> int:
    """Extract an integer bitfield from a little-endian record buffer.

    Args:
        record_bytes: Raw bytes of a single DB2 record.
        bit_offset: Starting bit offset from the start of the record.
        bit_size: Number of bits to read.
        signed: Whether to sign-extend the extracted value.

    Returns:
        The extracted integer value.
    """
    value = int.from_bytes(record_bytes, "little")
    raw = (value >> bit_offset) & ((1 << bit_size) - 1)
    if signed and bit_size > 0 and (raw & (1 << (bit_size - 1))):
        raw -= 1 << bit_size
    return raw


def _read_inline_string(
    data: bytes,
    record_base: int,
    record_index: int,
    record_size: int,
    field_byte_offset: int,
    stored_offset: int,
) -> str:
    """Resolve an inline WDC5 string pointer into the section string table.

    Args:
        data: Full DB2 file bytes.
        record_base: Byte offset of the section's record data in `data`.
        record_index: Zero-based index of the record within the section.
        record_size: Size of each fixed record in bytes.
        field_byte_offset: Byte offset of the string field within the record.
        stored_offset: Signed/unsigned 32-bit offset stored in the field.

    Returns:
        The decoded UTF-8 string, or an empty string if `stored_offset` is 0.
    """
    if stored_offset == 0:
        return ""
    pos = record_base + record_index * record_size + field_byte_offset + stored_offset
    if pos < 0 or pos >= len(data):
        return f"<invalid_str_offset:{stored_offset}>"
    end = data.index(b"\x00", pos)
    return data[pos:end].decode("utf-8", errors="replace")


def parse_wdc5_header(data: bytes) -> Wdc5Header:
    """Parse the main WDC5 header from DB2 bytes.

    Args:
        data: Raw bytes of the DB2 file.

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


def parse_liquid_type_db2(data: bytes) -> tuple[Wdc5Header, list[SectionHeader], list[LiquidTypeRow]]:
    """Parse all rows of `LiquidType.db2` (WDC5, layout `0xD1ECEEC9`).

    Args:
        data: Raw bytes of `LiquidType.db2`.

    Returns:
        Tuple of `(header, section_headers, rows)`.

    Raises:
        ValueError: If the file is encrypted, has unexpected section count, or fails layout checks.
    """
    header = parse_wdc5_header(data)
    offset = 136 + _MAIN_HEADER_AFTER_SCHEMA.size
    sections: list[SectionHeader] = []
    for _ in range(header.section_count):
        s_vals = _SECTION_HEADER.unpack_from(data, offset)
        offset += _SECTION_HEADER.size
        sections.append(SectionHeader(*s_vals))

    for idx, sec in enumerate(sections):
        if sec.tact_key_hash != 0:
            raise ValueError(f"Section {idx} is encrypted (tact_key_hash={sec.tact_key_hash:#x})")

    field_infos = [_FIELD_INFO.unpack_from(data, offset + i * _FIELD_INFO.size) for i in range(header.field_count)]
    offset += header.field_count * _FIELD_INFO.size
    _ = field_infos  # verified via field_storage_info

    fsi_list = [
        FieldStorageInfo(*_FIELD_STORAGE_INFO.unpack_from(data, offset + i * _FIELD_STORAGE_INFO.size))
        for i in range(header.field_storage_info_size // _FIELD_STORAGE_INFO.size)
    ]
    offset += header.field_storage_info_size
    offset += header.common_data_size

    pallet_base = offset
    pallets: dict[int, bytes] = {}
    p_cursor = pallet_base
    for idx, fsi in enumerate(fsi_list):
        if fsi.storage_type in (3, 4):
            pallets[idx] = data[p_cursor : p_cursor + fsi.additional_data_size]
            p_cursor += fsi.additional_data_size

    rows: list[LiquidTypeRow] = []
    for sec in sections:
        record_base = sec.file_offset
        after_strings = record_base + sec.record_count * header.record_size + sec.string_table_size
        id_list_offset = after_strings
        if sec.id_list_size != sec.record_count * 4:
            raise ValueError(
                f"Expected id_list_size={sec.record_count * 4}, got {sec.id_list_size} (flags={header.flags:#x})"
            )
        ids = struct.unpack_from(f"<{sec.record_count}I", data, id_list_offset)

        for rec_idx in range(sec.record_count):
            rec_start = record_base + rec_idx * header.record_size
            rb = data[rec_start : rec_start + header.record_size]

            name_off = struct.unpack_from("<I", rb, 0)[0]
            name = _read_inline_string(data, record_base, rec_idx, header.record_size, 0, name_off)

            tex_offs = struct.unpack_from("<6I", rb, 4)
            textures = tuple(
                _read_inline_string(data, record_base, rec_idx, header.record_size, 4 + t_i * 4, t_off)
                for t_i, t_off in enumerate(tex_offs)
            )

            def read_field_scalar(col: int, *, signed: bool = False) -> int:
                f = fsi_list[col]
                idx_or_val = _read_bits(rb, f.field_offset_bits, f.field_size_bits, signed=signed)
                if f.storage_type == 3:
                    return struct.unpack_from("<I", pallets[col], idx_or_val * 4)[0]
                return idx_or_val

            def read_field_float(col: int) -> float:
                raw_u32 = read_field_scalar(col, signed=False)
                return struct.unpack("<f", struct.pack("<I", raw_u32))[0]

            def read_field_array_u32(col: int, count: int) -> tuple[int, ...]:
                f = fsi_list[col]
                pallet_idx = _read_bits(rb, f.field_offset_bits, f.field_size_bits)
                stride = count * 4
                return struct.unpack_from(f"<{count}I", pallets[col], pallet_idx * stride)

            flags = read_field_scalar(2, signed=True)
            sound_bank = read_field_scalar(3)
            sound_id = read_field_scalar(4)
            spell_id = read_field_scalar(5)
            max_darken = read_field_float(6)
            fog_darken = read_field_float(7)
            amb_darken = read_field_float(8)
            dir_darken = read_field_float(9)
            light_id = read_field_scalar(10)
            particle_scale = read_field_float(11)
            particle_movement = read_field_scalar(12)
            particle_tex_slots = read_field_scalar(13)
            material_id = read_field_scalar(14)
            minimap_col = read_field_scalar(15)
            frame_counts = read_field_array_u32(16, 6)
            colors = read_field_array_u32(17, 3)
            ints = read_field_array_u32(19, 4)

            rows.append(
                LiquidTypeRow(
                    liquid_id=ids[rec_idx],
                    name=name,
                    textures=textures,
                    flags=flags,
                    sound_bank=sound_bank,
                    sound_id=sound_id,
                    spell_id=spell_id,
                    max_darken_depth=max_darken,
                    fog_darken_intensity=fog_darken,
                    amb_darken_intensity=amb_darken,
                    dir_darken_intensity=dir_darken,
                    light_id=light_id,
                    particle_scale=particle_scale,
                    particle_movement=particle_movement,
                    particle_tex_slots=particle_tex_slots,
                    material_id=material_id,
                    minimap_static_col=minimap_col,
                    frame_count_texture=frame_counts,
                    colors=(colors[0], colors[1], colors[2]),
                    ints=ints,
                )
            )
    return header, sections, rows


def format_argb_hex(color: int) -> str:
    """Format a uint32 ARGB/BGRA-packed color as `#RRGGBB (a=XX)` and raw hex.

    Args:
        color: 32-bit unsigned color integer (`0xAARRGGBB` in little-endian BGRA).

    Returns:
        Formatted string showing raw hex and RGB hex.
    """
    a = (color >> 24) & 0xFF
    r = (color >> 16) & 0xFF
    g = (color >> 8) & 0xFF
    b = color & 0xFF
    return f"0x{color:08X} (#{r:02X}{g:02X}{b:02X}, a=0x{a:02X})"


def resolve_liquid_type_fdid(listfile_path: Path | None) -> int:
    """Resolve `dbfilesclient/liquidtype.db2` FileDataID from listfile or standard constant.

    Args:
        listfile_path: Optional path to `community-listfile.csv`.

    Returns:
        The resolved FileDataID.
    """
    if listfile_path is None:
        return STANDARD_LIQUID_TYPE_FDID
    lf = Listfile.load(listfile_path, path_filter=lambda p: p == LIQUID_TYPE_PATH)
    fdid = lf.fdid_of(LIQUID_TYPE_PATH)
    return fdid if fdid is not None else STANDARD_LIQUID_TYPE_FDID


def main() -> None:
    """CLI entry point for probing `LiquidType.db2`."""
    parser = argparse.ArgumentParser(description="Inspect LiquidType.db2 from local CASC storage.")
    parser.add_argument("wow_root", type=Path, help="Path to WoW install root")
    parser.add_argument("--product", default="wowf", help="Product code (default: wowf)")
    parser.add_argument("--listfile", type=Path, default=None, help="Optional community-listfile.csv")
    args = parser.parse_args()

    fdid = resolve_liquid_type_fdid(args.listfile)
    with CascStorage(args.wow_root, args.product) as storage:
        print(f"Build: {storage.build} | Product: {args.product} | FDID: {fdid}")
        raw = storage.read_fdid(fdid)

    print(f"Raw size: {len(raw)} bytes")
    header, sections, rows = parse_liquid_type_db2(raw)
    print(
        f"Header: magic={header.magic} ver={header.version_num} schema={header.schema_string!r} "
        f"records={header.record_count} fields={header.field_count} rec_size={header.record_size} "
        f"str_size={header.string_table_size} table_hash={header.table_hash:#010x} "
        f"layout_hash={header.layout_hash:#010x} min_id={header.min_id} max_id={header.max_id} "
        f"flags={header.flags:#x} id_index={header.id_index} sections={header.section_count}"
    )
    for i, sec in enumerate(sections):
        print(
            f"Section[{i}]: file_offset={sec.file_offset} records={sec.record_count} "
            f"str_size={sec.string_table_size} id_list_size={sec.id_list_size}"
        )

    by_id = {row.liquid_id: row for row in rows}
    print("\n=== TARGET 25 IDs ===")
    print(
        f"{'ID':>5} | {'Name':<24} | {'Bank':<6} | {'Flags':>7} | {'Mat':>3} | "
        f"{'MinimapStaticCol':<28} | {'Color[0..2]':<36} | Texture[0]"
    )
    print("-" * 145)
    for tid in TARGET_IDS:
        row = by_id.get(tid)
        if row is None:
            print(f"{tid:>5} | <MISSING>")
            continue
        bank_str = f"{row.sound_bank}:{SOUND_BANK_NAMES.get(row.sound_bank, '?')}"
        cols_str = ",".join(f"0x{c:08X}" for c in row.colors)
        print(
            f"{row.liquid_id:>5} | {row.name:<24} | {bank_str:<6} | {row.flags:#07x} | "
            f"{row.material_id:>3} | {format_argb_hex(row.minimap_static_col):<28} | "
            f"{cols_str:<36} | {row.textures[0]}"
        )

    print(f"\n=== ALL {len(rows)} RECORDS ===")
    for row in rows:
        bank_str = SOUND_BANK_NAMES.get(row.sound_bank, str(row.sound_bank))
        cols_str = ",".join(f"0x{c:08X}" for c in row.colors)
        print(
            f"{row.liquid_id:>5} | {row.name:<26} | {bank_str:<6} | flags={row.flags:#06x} | "
            f"mat={row.material_id:>2} | mmc={format_argb_hex(row.minimap_static_col)} | "
            f"cols=[{cols_str}] | tex0={row.textures[0]!r}"
        )


if __name__ == "__main__":
    main()
