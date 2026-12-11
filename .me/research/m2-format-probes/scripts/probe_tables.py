"""Read-only probe of the client table container (WDC5) for the tables the travel router needs.

Per table it reports: presence in the local storage, container header fields, per-section header fields (including the
encryption key lookup value), a header size cross-check, and the field storage summary. For LiquidType, the three Taxi
tables and AreaTable it also decodes rows through the importer's `wowread.db2` helpers, but only when the layout hash,
the column count and the column widths match the scout's column list. Columns the helpers cannot decode (common-data
and pallet-array storage) are listed with the exact reason instead of being guessed.

Output is numbers only: counts, ids, flag values, hashes and sizes. No table string is read.

Run it through the importer container (see findings.md). Example, inside the container:
    python /probe/scripts/probe_tables.py /wow --out /probe/out/tables.json
"""

from __future__ import annotations

import struct
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from probe_common import (  # noqa: E402
    EXIT_FAILURE,
    EXIT_NO_DATA,
    EXIT_OK,
    EXIT_OUTPUT,
    EXIT_STORAGE,
    build_parser,
    eprint,
    histogram,
    open_storage,
    write_json,
)
from wowread.blte import iter_blte_blocks  # noqa: E402
from wowread.db2 import (  # noqa: E402
    _FIELD_STORAGE_INFO,
    _MAIN_HEADER_AFTER_SCHEMA,
    _MAIN_HEADER_OFFSET,
    _SECTION_HEADER,
    _FieldStorageInfo,
    _read_bits,
    _read_scalar_int,
)
from wowread.errors import EncryptedBlockError, FormatError, WowReadError  # noqa: E402
from wowread.listfile import Listfile  # noqa: E402

DEFAULT_LIMIT = 50000
_FIELD_META_SIZE = 4
_SECTION_STRUCT_SIZE = _SECTION_HEADER.size
_FIXED_HEADER_SIZE = _MAIN_HEADER_OFFSET + _MAIN_HEADER_AFTER_SCHEMA.size
_DECODABLE_STORAGE = frozenset({0, 1, 3, 5})
_STORAGE_COMMON = 2
_STORAGE_PALLET_ARRAY = 4

# The importer has no TACT key store: blte.py raises EncryptedBlockError on every mode E block.
KNOWN_TACT_KEY_HASHES: frozenset[int] = frozenset()


@dataclass(frozen=True, slots=True)
class ColumnSpec:
    """One column the probe decodes, by position in the field storage list.

    Attributes:
        name: Label used in the output (the scout's column name).
        col: Zero-based column index in the field storage list (arrays count once; a non-inline id is not a column).
        kind: `int` or `float`.
        count: Array length (1 for scalars).
        stat: `range` (min, max, non-zero count), `distinct` (adds a value histogram) or `flags` (histogram in hex).
    """

    name: str
    col: int
    kind: str = "int"
    count: int = 1
    stat: str = "range"


@dataclass(frozen=True, slots=True)
class TableSpec:
    """What the scout says about one table.

    Attributes:
        name: Label used in the output.
        fdid: FileDataID from the scout.
        layout_hashes: Layout hashes the scout lists for the local build.
        column_count: Number of stored columns in the scout's column list.
        id_col: Column index of an inline id, or None when the id comes from the section id list.
        columns: Columns to decode (empty means header only).
        keep_rows: Output every decoded row as a list of the decoded column values (LiquidType only).
    """

    name: str
    fdid: int
    layout_hashes: frozenset[int]
    column_count: int
    id_col: int | None = None
    columns: tuple[ColumnSpec, ...] = ()
    keep_rows: bool = False


TABLES: tuple[TableSpec, ...] = (
    TableSpec(
        "TaxiNodes",
        1068100,
        frozenset({0xE7B597F0}),
        15,
        id_col=4,
        columns=(
            ColumnSpec("Pos", 1, "float", 3),
            ColumnSpec("MapOffset", 2, "float", 2),
            ColumnSpec("FlightMapOffset", 3, "float", 2),
            ColumnSpec("ID", 4),
            ColumnSpec("ContinentID", 5, stat="distinct"),
            ColumnSpec("ConditionID", 6),
            ColumnSpec("CharacterBitNumber", 7),
            ColumnSpec("Flags", 8, stat="flags"),
            ColumnSpec("UiTextureKitID", 9),
            ColumnSpec("MinimapAtlasMemberID", 10),
            ColumnSpec("Facing", 11, "float"),
            ColumnSpec("SpecialIconConditionID", 12),
            ColumnSpec("VisibilityConditionID", 13),
            ColumnSpec("MountCreatureID", 14, count=2),
        ),
    ),
    TableSpec(
        "TaxiPath",
        1067802,
        frozenset({0xA303DE51}),
        4,
        id_col=0,
        columns=(
            ColumnSpec("ID", 0),
            ColumnSpec("FromTaxiNode", 1, stat="distinct"),
            ColumnSpec("ToTaxiNode", 2, stat="distinct"),
            ColumnSpec("Cost", 3),
        ),
    ),
    TableSpec(
        "TaxiPathNode",
        1000437,
        frozenset({0xFE362E70}),
        9,
        id_col=1,
        columns=(
            ColumnSpec("Loc", 0, "float", 3),
            ColumnSpec("ID", 1),
            ColumnSpec("PathID", 2, stat="distinct"),
            ColumnSpec("NodeIndex", 3),
            ColumnSpec("ContinentID", 4, stat="distinct"),
            ColumnSpec("Flags", 5, stat="flags"),
            ColumnSpec("Delay", 6),
            ColumnSpec("ArrivalEventID", 7),
            ColumnSpec("DepartureEventID", 8),
        ),
    ),
    TableSpec(
        "AreaTable",
        1353545,
        frozenset({0x9995B797}),
        24,
        columns=(
            ColumnSpec("ContinentID", 2, stat="distinct"),
            ColumnSpec("ParentAreaID", 3),
            ColumnSpec("FactionGroupMask", 14, stat="flags"),
            ColumnSpec("ContentTuningID", 21),
        ),
    ),
    TableSpec("ContentTuning", 1962930, frozenset({0xA3E13004}), 19),
    TableSpec("TransportAnimation", 1140686, frozenset({0xE622B105}), 3),
    TableSpec("GameObjects", 841620, frozenset({0x44BD453C}), 15),
    TableSpec("GameObjectDisplayInfo", 1266277, frozenset({0x16D1DD61}), 9),
    TableSpec(
        "WorldSafeLocs",
        1369425,
        frozenset({0x2218CF74, 0x605EA8A6, 0x72C9D0E4, 0x77BDA904, 0xAA5CA0A8, 0xD3E152D4, 0xF93B18FC}),
        4,
    ),
    TableSpec("Faction", 1361972, frozenset({0x6D443C38}), 21),
    TableSpec("FactionTemplate", 1361579, frozenset({0x22B6DC22}), 7),
    TableSpec("Map", 1349477, frozenset({0xD43AFAC3}), 26),
    TableSpec(
        "LiquidType",
        1371380,
        frozenset({0xD1ECEEC9}),
        21,
        columns=(
            ColumnSpec("Flags", 2, stat="flags"),
            ColumnSpec("SoundBank", 3, stat="distinct"),
            ColumnSpec("SoundID", 4),
            ColumnSpec("SpellID", 5),
            ColumnSpec("MaterialID", 14, stat="distinct"),
        ),
        keep_rows=True,
    ),
)


@dataclass(slots=True)
class DecodedTable:
    """Rows decoded from one table.

    Attributes:
        ids: Record ids in row order.
        values: Decoded values by column name, one entry per row (a float or int, or a tuple for arrays).
        undecodable: Column name to the reason it was not decoded.
        problems: Reasons the whole decode was not attempted or was cut short.
        rows_total: Rows found in the unencrypted sections.
    """

    ids: list[int] = field(default_factory=list)
    values: dict[str, list[Any]] = field(default_factory=dict)
    undecodable: dict[str, dict[str, Any]] = field(default_factory=dict)
    problems: list[str] = field(default_factory=list)
    rows_total: int = 0


def parse_header(data: bytes) -> dict[str, Any]:
    """Decode the fixed WDC5 header.

    Args:
        data: Table bytes (at least the first 204 bytes).

    Returns:
        Header fields. `magic` is the 4 ASCII characters; the schema string is not returned.

    Raises:
        ValueError: If the data is shorter than the fixed header.
    """
    if len(data) < _FIXED_HEADER_SIZE:
        raise ValueError(f"short header: {len(data)} bytes")
    magic = data[:4].decode("ascii", errors="replace")
    (schema_version,) = struct.unpack_from("<I", data, 4)
    values = _MAIN_HEADER_AFTER_SCHEMA.unpack_from(data, _MAIN_HEADER_OFFSET)
    header = {
        "magic": magic,
        "schema_version": schema_version,
        "record_count": values[0],
        "field_count": values[1],
        "record_size": values[2],
        "string_table_size": values[3],
        "table_hash": values[4],
        "layout_hash": values[5],
        "min_id": values[6],
        "max_id": values[7],
        "locale": values[8],
        "flags": values[9],
        "id_index": values[10],
        "total_field_count": values[11],
        "bitpacked_data_offset": values[12],
        "lookup_column_count": values[13],
        "field_storage_info_size": values[14],
        "common_data_size": values[15],
        "pallet_data_size": values[16],
        "section_count": values[17],
    }
    return header


def parse_sections(data: bytes, header: dict[str, Any]) -> list[dict[str, Any]]:
    """Decode the section headers that follow the fixed header.

    Args:
        data: Table bytes.
        header: Result of `parse_header`.

    Returns:
        One dict per section with the header fields of that section.

    Raises:
        ValueError: If the section count is implausible or the headers run past the data.
    """
    count = header["section_count"]
    end = _FIXED_HEADER_SIZE + count * _SECTION_STRUCT_SIZE
    if count > 64 or end > len(data):
        raise ValueError(f"section headers do not fit: count={count}, bytes={len(data)}")
    sections: list[dict[str, Any]] = []
    for index in range(count):
        values = _SECTION_HEADER.unpack_from(data, _FIXED_HEADER_SIZE + index * _SECTION_STRUCT_SIZE)
        sections.append(
            {
                "index": index,
                "tact_key_hash": values[0],
                "file_offset": values[1],
                "record_count": values[2],
                "string_table_size": values[3],
                "offset_records_end": values[4],
                "id_list_size": values[5],
                "relationship_data_size": values[6],
                "offset_map_id_count": values[7],
                "copy_table_count": values[8],
            }
        )
    return sections


def header_arithmetic(header: dict[str, Any], sections: list[dict[str, Any]]) -> dict[str, Any]:
    """Cross-check the header block sizes against the first section's file offset.

    The header region is: fixed header, section headers, field meta (4 bytes per field), field storage info,
    pallet data, common data, then (in some readers) one id list per encrypted section. The scout found the two
    reference readers disagree on whether the field meta count is `field_count` or `total_field_count`. A zero
    delta for one of them settles it for this table.

    Args:
        header: Result of `parse_header`.
        sections: Result of `parse_sections`.

    Returns:
        The two candidate region ends, the first section's file offset, and the signed deltas.
    """
    base = _FIXED_HEADER_SIZE + header["section_count"] * _SECTION_STRUCT_SIZE
    tail = header["field_storage_info_size"] + header["pallet_data_size"] + header["common_data_size"]
    end_field_count = base + header["field_count"] * _FIELD_META_SIZE + tail
    end_total_count = base + header["total_field_count"] * _FIELD_META_SIZE + tail
    first_offset = sections[0]["file_offset"] if sections else 0
    result = {
        "first_section_file_offset": first_offset,
        "region_end_with_field_count": end_field_count,
        "region_end_with_total_field_count": end_total_count,
        "delta_with_field_count": first_offset - end_field_count,
        "delta_with_total_field_count": first_offset - end_total_count,
        "field_count_equals_total": header["field_count"] == header["total_field_count"],
        "storage_info_entries": header["field_storage_info_size"] // _FIELD_STORAGE_INFO.size,
        "storage_info_size_is_multiple": header["field_storage_info_size"] % _FIELD_STORAGE_INFO.size == 0,
    }
    return result


def parse_storage_info(data: bytes, header: dict[str, Any]) -> list[_FieldStorageInfo]:
    """Decode the field storage descriptors, positioned with `field_count` field meta entries before them.

    Args:
        data: Table bytes.
        header: Result of `parse_header`.

    Returns:
        One descriptor per column. Empty when the descriptors do not fit in `data`.
    """
    start = (
        _FIXED_HEADER_SIZE
        + header["section_count"] * _SECTION_STRUCT_SIZE
        + header["field_count"] * _FIELD_META_SIZE
    )
    size = header["field_storage_info_size"]
    if start + size > len(data):
        return []
    entries = size // _FIELD_STORAGE_INFO.size
    infos = [
        _FieldStorageInfo(*_FIELD_STORAGE_INFO.unpack_from(data, start + index * _FIELD_STORAGE_INFO.size))
        for index in range(entries)
    ]
    return infos


def build_pallets(data: bytes, header: dict[str, Any], infos: list[_FieldStorageInfo]) -> dict[int, bytes]:
    """Slice the pallet block into one buffer per pallet column (pallet block before the common block).

    Args:
        data: Table bytes.
        header: Result of `parse_header`.
        infos: Result of `parse_storage_info`.

    Returns:
        Column index to its pallet bytes. Columns whose pallet runs past the data are left out.
    """
    offset = (
        _FIXED_HEADER_SIZE
        + header["section_count"] * _SECTION_STRUCT_SIZE
        + header["field_count"] * _FIELD_META_SIZE
        + header["field_storage_info_size"]
    )
    pallets: dict[int, bytes] = {}
    for column, info in enumerate(infos):
        if info.storage_type not in (3, 4):
            continue
        end = offset + info.additional_data_size
        if end <= len(data):
            pallets[column] = data[offset:end]
        offset = end
    return pallets


def storage_summary(infos: list[_FieldStorageInfo]) -> dict[str, Any]:
    """Summarize the field storage descriptors for the output.

    Args:
        infos: Result of `parse_storage_info`.

    Returns:
        Entry count, a count per storage type, and one `[offset_bits, size_bits, storage_type, additional_size,
        first_value]` row per column.
    """
    by_type = Counter(info.storage_type for info in infos)
    columns = [
        [info.field_offset_bits, info.field_size_bits, info.storage_type, info.additional_data_size, info.val1]
        for info in infos
    ]
    return {"entries": len(infos), "by_type": histogram(by_type), "columns": columns}


def check_layout(spec: TableSpec, header: dict[str, Any], infos: list[_FieldStorageInfo]) -> list[str]:
    """List the reasons the scout's column list cannot be applied to this file.

    Args:
        spec: The scout's table description.
        header: Result of `parse_header`.
        infos: Result of `parse_storage_info`.

    Returns:
        Reasons (empty when the layout hash, column count and storage entry count all match).
    """
    reasons: list[str] = []
    if header["layout_hash"] not in spec.layout_hashes:
        reasons.append("layout_hash_differs_from_scout")
    if header["field_count"] != spec.column_count:
        reasons.append("field_count_differs_from_scout")
    if len(infos) != spec.column_count:
        reasons.append("storage_info_entries_differ_from_scout")
    return reasons


def column_problem(column: ColumnSpec, infos: list[_FieldStorageInfo]) -> dict[str, Any] | None:
    """Say why one column cannot be decoded by the importer's helpers, or None when it can.

    Args:
        column: Column to decode.
        infos: Field storage descriptors.

    Returns:
        A reason dict, or None.
    """
    if column.col >= len(infos):
        return {"reason": "column_index_out_of_range"}
    info = infos[column.col]
    if info.storage_type == _STORAGE_COMMON:
        return {
            "reason": "common_data_not_read_by_db2py",
            "storage_type": info.storage_type,
            "default_value": info.val1,
            "override_pairs": info.additional_data_size // 8,
        }
    if info.storage_type == _STORAGE_PALLET_ARRAY:
        return {
            "reason": "pallet_array_not_supported_by_db2py",
            "storage_type": info.storage_type,
            "additional_size": info.additional_data_size,
        }
    if info.storage_type not in _DECODABLE_STORAGE:
        return {"reason": "unknown_storage_type", "storage_type": info.storage_type}
    is_plain = info.storage_type == 0
    if column.count > 1 and not is_plain:
        return {"reason": "array_column_not_plain", "storage_type": info.storage_type}
    if column.kind == "float":
        expected_bits = 32 * column.count
        if not is_plain or info.field_size_bits != expected_bits:
            return {
                "reason": "float_column_width_differs_from_scout",
                "storage_type": info.storage_type,
                "size_bits": info.field_size_bits,
                "expected_bits": expected_bits,
            }
    if column.count > 1 and info.field_size_bits % column.count != 0:
        return {"reason": "array_width_not_divisible", "size_bits": info.field_size_bits}
    return None


def decode_value(
    column: ColumnSpec,
    record: bytes,
    infos: list[_FieldStorageInfo],
    pallets: dict[int, bytes],
) -> Any:
    """Decode one column of one record.

    Args:
        column: Column to decode (already checked by `column_problem`).
        record: Record bytes.
        infos: Field storage descriptors.
        pallets: Pallet buffers by column.

    Returns:
        A number, or a tuple of numbers for arrays.

    Raises:
        FormatError: If the importer's helper rejects the column.
    """
    info = infos[column.col]
    if column.kind == "float":
        total_bits = 32 * column.count
        raw = _read_bits(record, info.field_offset_bits, total_bits)
        floats = struct.unpack(f"<{column.count}f", raw.to_bytes(4 * column.count, "little"))
        return floats[0] if column.count == 1 else floats
    if column.count == 1:
        return _read_scalar_int(record, infos, pallets, column.col, signed_pallet=False)
    element_bits = info.field_size_bits // column.count
    parts = tuple(
        _read_bits(record, info.field_offset_bits + index * element_bits, element_bits) for index in range(column.count)
    )
    return parts


def section_ids(data: bytes, header: dict[str, Any], section: dict[str, Any]) -> list[int] | None:
    """Read the id list of a dense section.

    Args:
        data: Table bytes.
        header: Result of `parse_header`.
        section: One entry of `parse_sections`.

    Returns:
        The ids, or None when the section has no id list of the expected size or it runs past the data.
    """
    count = section["record_count"]
    if section["id_list_size"] != count * 4:
        return None
    start = section["file_offset"] + count * header["record_size"] + section["string_table_size"]
    if start + count * 4 > len(data):
        return None
    ids = list(struct.unpack_from(f"<{count}I", data, start))
    return ids


def decode_table(
    spec: TableSpec,
    data: bytes,
    header: dict[str, Any],
    sections: list[dict[str, Any]],
    limit: int,
) -> DecodedTable:
    """Decode the columns the scout names, for the unencrypted dense sections.

    Args:
        spec: The scout's table description.
        data: Table bytes (possibly cut at the first encrypted block).
        header: Result of `parse_header`.
        sections: Result of `parse_sections`.
        limit: Maximum number of rows to decode.

    Returns:
        The decoded values, or the reasons nothing was decoded.
    """
    result = DecodedTable()
    infos = parse_storage_info(data, header)
    if not infos:
        result.problems.append("storage_info_not_in_data")
        return result
    reasons = check_layout(spec, header, infos)
    if reasons:
        result.problems.extend(reasons)
        return result
    if header["flags"] & 0x1:
        result.problems.append("sparse_table_not_supported")
        return result
    pallets = build_pallets(data, header, infos)
    if spec.id_col is not None:
        id_problem = column_problem(ColumnSpec("ID", spec.id_col), infos)
        if id_problem is not None:
            result.problems.append(f"id_column_{id_problem['reason']}")
            return result
    usable: list[ColumnSpec] = []
    for column in spec.columns:
        problem = column_problem(column, infos)
        if problem is None:
            usable.append(column)
            result.values[column.name] = []
        else:
            result.undecodable[column.name] = problem
    record_size = header["record_size"]
    for section in sections:
        if section["tact_key_hash"] != 0:
            continue
        count = section["record_count"]
        result.rows_total += count
        end = section["file_offset"] + count * record_size
        if end > len(data):
            result.problems.append(f"section_{section['index']}_records_not_in_data")
            continue
        ids = section_ids(data, header, section) if spec.id_col is None else None
        if spec.id_col is None and ids is None:
            result.problems.append(f"section_{section['index']}_id_list_missing")
            continue
        for row in range(count):
            if len(result.ids) >= limit:
                break
            start = section["file_offset"] + row * record_size
            record = data[start : start + record_size]
            try:
                for column in usable:
                    result.values[column.name].append(decode_value(column, record, infos, pallets))
                if spec.id_col is None:
                    row_id = ids[row] if ids is not None else 0
                else:
                    row_id = _read_scalar_int(record, infos, pallets, spec.id_col, signed_pallet=False)
            except FormatError as exc:
                result.problems.append(f"row_decode_{type(exc).__name__}")
                for column in usable:
                    del result.values[column.name][len(result.ids) :]
                break
            result.ids.append(row_id)
    return result


def column_stats(column: ColumnSpec, values: list[Any]) -> dict[str, Any]:
    """Compute the statistics of one decoded column.

    Args:
        column: Column description.
        values: One decoded value per row.

    Returns:
        Min, max and non-zero count (per component for arrays), plus a histogram for `distinct` and `flags` columns.
    """
    if not values:
        return {"rows": 0}
    stats: dict[str, Any] = {"rows": len(values)}
    if column.count > 1:
        components = []
        for index in range(column.count):
            part = [value[index] for value in values]
            components.append({"min": min(part), "max": max(part), "nonzero": sum(1 for item in part if item != 0)})
        stats["components"] = components
        return stats
    stats["min"] = min(values)
    stats["max"] = max(values)
    stats["nonzero"] = sum(1 for item in values if item != 0)
    if column.stat in ("distinct", "flags"):
        counter = Counter(values)
        stats["distinct"] = len(counter)
        stats["histogram"] = histogram(counter, as_hex=column.stat == "flags", cap=64)
    return stats


def missing_ids(references: list[int], known: set[int]) -> int:
    """Count references to ids that are not in the known set.

    Args:
        references: Referencing values.
        known: Ids that exist.

    Returns:
        How many references point outside `known`.
    """
    missing = sum(1 for value in references if value not in known)
    return missing


def foreign_key_checks(decoded: dict[str, DecodedTable]) -> dict[str, int]:
    """Count dangling references between the Taxi tables.

    Args:
        decoded: Decoded tables by table name.

    Returns:
        Counts of references to ids missing from the target table, for every pair where both tables decoded.
    """
    checks: dict[str, int] = {}
    nodes = decoded.get("TaxiNodes")
    paths = decoded.get("TaxiPath")
    path_nodes = decoded.get("TaxiPathNode")
    if nodes and paths and nodes.ids and "FromTaxiNode" in paths.values and "ToTaxiNode" in paths.values:
        node_ids = set(nodes.ids)
        checks["taxipath_from_missing_in_taxinodes"] = missing_ids(paths.values["FromTaxiNode"], node_ids)
        checks["taxipath_to_missing_in_taxinodes"] = missing_ids(paths.values["ToTaxiNode"], node_ids)
    if paths and path_nodes and paths.ids and "PathID" in path_nodes.values:
        checks["taxipathnode_pathid_missing_in_taxipath"] = missing_ids(path_nodes.values["PathID"], set(paths.ids))
        per_path = Counter(path_nodes.values["PathID"])
        checks["taxipathnode_paths_used"] = len(per_path)
        checks["taxipathnode_nodes_per_path_min"] = min(per_path.values()) if per_path else 0
        checks["taxipathnode_nodes_per_path_max"] = max(per_path.values()) if per_path else 0
    return checks


def read_table_bytes(storage: Any, ekey: bytes) -> tuple[bytes, str]:
    """Read a table, stopping at the first encrypted block instead of failing.

    A table such as Map has encrypted tail blocks. The unencrypted head still holds the header, the section headers and
    the unencrypted sections, so the decoded head is returned with a status.

    Args:
        storage: Open `CascStorage`.
        ekey: Encoding key of the table.

    Returns:
        `(bytes, status)` where status is `complete`, `truncated_at_encrypted_block`, `truncated_<ErrorName>` or
        `not_in_local_index`.
    """
    # The index and archive readers are internal to CascStorage; `read_fdid` offers no partial read.
    location = storage._index.find(ekey)
    if location is None:
        return b"", "not_in_local_index"
    raw = storage._archives.read(location)
    blocks: list[bytes] = []
    status = "complete"
    try:
        for block in iter_blte_blocks(raw):
            blocks.append(block)
    except EncryptedBlockError:
        status = "truncated_at_encrypted_block"
    except WowReadError as exc:
        status = f"truncated_{type(exc).__name__}"
    return b"".join(blocks), status


def analyze_table(spec: TableSpec, data: bytes, limit: int) -> tuple[dict[str, Any], DecodedTable | None]:
    """Describe one table from its bytes.

    Args:
        spec: The scout's table description.
        data: Table bytes.
        limit: Maximum number of rows to decode.

    Returns:
        `(report, decoded)`. `decoded` is None when the header cannot be read or the spec has no columns.
    """
    report: dict[str, Any] = {"bytes_available": len(data)}
    try:
        header = parse_header(data)
        sections = parse_sections(data, header)
    except ValueError as exc:
        report["header_error"] = type(exc).__name__
        return report, None
    report["header"] = header
    report["layout_hash_matches_scout"] = header["layout_hash"] in spec.layout_hashes
    report["scout_layout_hash_count"] = len(spec.layout_hashes)
    report["scout_column_count"] = spec.column_count
    report["sections"] = [
        {
            "index": section["index"],
            "record_count": section["record_count"],
            "string_table_size": section["string_table_size"],
            "file_offset": section["file_offset"],
            "id_list_size": section["id_list_size"],
            "relationship_data_size": section["relationship_data_size"],
            "copy_table_count": section["copy_table_count"],
            "offset_map_id_count": section["offset_map_id_count"],
            "tact_key_hash": section["tact_key_hash"],
            "key_is_zero": section["tact_key_hash"] == 0,
            "importer_knows_key": section["tact_key_hash"] in KNOWN_TACT_KEY_HASHES,
        }
        for section in sections
    ]
    report["header_arithmetic"] = header_arithmetic(header, sections)
    infos = parse_storage_info(data, header)
    report["storage"] = storage_summary(infos)
    if not spec.columns:
        return report, None
    decoded = decode_table(spec, data, header, sections, limit)
    decode_report: dict[str, Any] = {
        "rows_total_unencrypted": decoded.rows_total,
        "rows_decoded": len(decoded.ids),
        "limited": len(decoded.ids) >= limit and decoded.rows_total > len(decoded.ids),
        "problems": decoded.problems,
        "undecodable_columns": decoded.undecodable,
        "columns": {},
    }
    for column in spec.columns:
        if column.name in decoded.values:
            decode_report["columns"][column.name] = column_stats(column, decoded.values[column.name])
    if spec.keep_rows and decoded.ids:
        names = [column.name for column in spec.columns if column.name in decoded.values]
        decode_report["row_columns"] = ["ID"] + names
        decode_report["rows"] = [
            [row_id] + [decoded.values[name][index] for name in names] for index, row_id in enumerate(decoded.ids)
        ]
    report["decode"] = decode_report
    return report, decoded


def load_listfile_fdids(listfile_path: Path | None) -> dict[str, int]:
    """Look up each table's FileDataID by listfile name.

    Args:
        listfile_path: A community listfile on disk, or None to skip the lookup. The file is only read, never downloaded.

    Returns:
        Table name to the FileDataID the listfile gives. Tables the listfile does not know are left out.
    """
    if listfile_path is None:
        return {}
    listfile = Listfile.load(listfile_path, path_filter=lambda path: path.startswith("dbfilesclient/"))
    found: dict[str, int] = {}
    for spec in TABLES:
        fdid = listfile.fdid_of(f"dbfilesclient/{spec.name.lower()}.db2")
        if fdid is not None:
            found[spec.name] = fdid
    return found


def run(storage: Any, limit: int, listfile_path: Path | None) -> dict[str, Any]:
    """Probe every table.

    Args:
        storage: Open `CascStorage`.
        limit: Maximum number of rows to decode per table.
        listfile_path: Optional listfile for the by-name check.

    Returns:
        The result document.
    """
    fdids = {spec.fdid for spec in TABLES}
    by_name = load_listfile_fdids(listfile_path)
    fdids |= set(by_name.values())
    preferred = storage.locate_fdids(fdids)
    local = storage.locate_local_fdids(fdids)
    decoded: dict[str, DecodedTable] = {}
    tables: dict[str, Any] = {}
    for spec in TABLES:
        entry: dict[str, Any] = {
            "scout_fdid": spec.fdid,
            "resolves_in_root_and_encoding": spec.fdid in preferred,
            "resolves_to_a_local_variant": spec.fdid in local,
        }
        if listfile_path is not None:
            listed = by_name.get(spec.name)
            entry["listfile_fdid"] = listed
            entry["listfile_matches_scout"] = None if listed is None else listed == spec.fdid
        ekey = local.get(spec.fdid) or preferred.get(spec.fdid)
        if ekey is None:
            entry["status"] = "not_resolvable"
            tables[spec.name] = entry
            continue
        try:
            data, status = read_table_bytes(storage, ekey)
        except (WowReadError, OSError) as exc:
            entry["status"] = f"read_failed_{type(exc).__name__}"
            tables[spec.name] = entry
            continue
        entry["status"] = status
        report, table = analyze_table(spec, data, limit)
        entry.update(report)
        if table is not None:
            decoded[spec.name] = table
        tables[spec.name] = entry
    document = {
        "probe": "tables",
        "build": storage.build,
        "limit": limit,
        "content_tuning_link": {
            "note": "the scout names a column, not a table: AreaTable.ContentTuningID",
            "areatable_column_index": 21,
        },
        "tables": tables,
        "taxi_foreign_keys": foreign_key_checks(decoded),
    }
    return document


def main(argv: list[str] | None = None) -> int:
    """Command-line entry point.

    Args:
        argv: Arguments (defaults to `sys.argv`).

    Returns:
        The exit code.
    """
    parser = build_parser("Probe the client table container for the travel router tables.", DEFAULT_LIMIT)
    parser.add_argument("--listfile", type=Path, default=None, help="community listfile to check names (read only)")
    args = parser.parse_args(argv)
    try:
        storage = open_storage(args.wow_root, args.product)
    except (OSError, WowReadError) as exc:
        eprint(f"cannot open storage: {type(exc).__name__}")
        return EXIT_STORAGE
    try:
        with storage:
            document = run(storage, args.limit, args.listfile)
    except (OSError, WowReadError) as exc:
        eprint(f"probe failed: {type(exc).__name__}")
        return EXIT_FAILURE
    document["seed"] = args.seed
    readable = [name for name, entry in document["tables"].items() if "header" in entry]
    try:
        write_json(args.out, document)
    except OSError as exc:
        eprint(f"cannot write output: {type(exc).__name__}")
        return EXIT_OUTPUT
    print(f"build {document['build']}: {len(readable)} of {len(TABLES)} tables with a readable header")
    for name, entry in document["tables"].items():
        header = entry.get("header")
        if header is None:
            print(f"  {name}: {entry['status']}")
            continue
        print(
            f"  {name}: {header['magic']} layout=0x{header['layout_hash']:08x} rows={header['record_count']} "
            f"sections={header['section_count']} scout_layout_match={entry['layout_hash_matches_scout']}"
        )
    return EXIT_OK if readable else EXIT_NO_DATA


if __name__ == "__main__":
    sys.exit(main())
