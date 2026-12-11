"""Read-only probe of the collision data in M2 models and WMO files placed by a seeded tile sample.

It samples tiles from the client's own map index files, reads their `_obj0` ADTs for the WMO and M2 placements, then
samples WMO roots, WMO groups (level of detail 0) and M2 models and measures:

- M2: container magic, MD20 version, the collision arrays at the header offsets 0xD8 to 0xEC, whether each array lies
  inside the MD20 block, whether triangle indices stay below the vertex count, and whether the normal count equals the
  triangle count.
- WMO groups: chunk ids present, the joint histogram of the MOPY/MPY2 flags and "material is the collision marker",
  how many faces each candidate collide rule keeps, group flags, and the group liquid field.
- WMO roots: MOHD flags, doodad set and definition counts, and whether doodad names come as file ids or a name table.

The importer's convenience parsers are not used: `parse_wmo_group` keeps only the first of duplicate subchunks and drops
collision-only faces, `parse_wmo_root` discards the doodad counts, and `parse_m2` checks only a 0xB8 byte header.

Output is numbers only: counts, flag values, ids, versions and sizes. No name, string or geometry is written.

Run it through the importer container (see findings.md). Example, inside the container:
    python /probe/scripts/probe_models.py /wow --out /probe/out/models.json
"""

from __future__ import annotations

import random
import struct
import sys
from collections import Counter
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from probe_common import (  # noqa: E402
    DEFAULT_WDT_FDIDS,
    EXIT_FAILURE,
    EXIT_NO_DATA,
    EXIT_OK,
    EXIT_OUTPUT,
    EXIT_STORAGE,
    MDDF_FLAG_FDID_NAME,
    MODF_FLAG_FDID_NAME,
    Deadline,
    build_parser,
    chunks_lenient,
    eprint,
    forward_chunks_lenient,
    histogram,
    load_tile_index,
    open_storage,
    parse_wdt_overrides,
    read_batch,
    read_obj0_placements,
    sample_tiles,
    write_json,
)
from wowread.errors import WowReadError  # noqa: E402

DEFAULT_LIMIT = 150
DEFAULT_TILES = 40
M2_COLLISION_OFFSET = 0xD8
M2_MIN_HEADER = 0xF0
M2_SCAN_FIRST = 0xC0
M2_SCAN_LAST = 0xF4
M2_MAX_ELEMENTS = 5_000_000
MOGP_HEADER_SIZE = 68
MOGP_FLAGS_OFFSET = 8
MOGP_LIQUID_OFFSET = 52
MOHD_SIZE = 64
MOPY_MARKER = 0xFF
MPY2_MARKER = 0xFFFF
FACE_FLAG_DETAIL = 0x04
FACE_FLAG_COLLISION = 0x08
FACE_FLAG_RENDER = 0x20
GROUP_FLAG_BSP = 0x1
GROUP_FLAG_UNREACHABLE = 0x80
GROUP_FLAG_ANTIPORTAL = 0x4000000
MLIQ_HEADER = struct.Struct("<IIII3fH")
MLIQ_NO_LIQUID_NIBBLE = 0xF


def locate_md20(data: bytes) -> tuple[memoryview | None, list[str], bool]:
    """Find the MD20 block of an M2 file.

    Args:
        data: M2 file bytes.

    Returns:
        `(md20, chunk_ids, is_clean)`. `md20` is the whole file for a raw MD20 file, the MD21 payload for a chunked
        file, or None when neither is there. `chunk_ids` lists the top-level chunk ids of a chunked file.
    """
    view = memoryview(data)
    if bytes(view[:4]) == b"MD20":
        return view, [], True
    chunks, is_clean = forward_chunks_lenient(view)
    chunk_ids = [chunk_id for chunk_id, _ in chunks]
    for chunk_id, payload in chunks:
        if chunk_id == "MD21":
            return payload, chunk_ids, is_clean
    return None, chunk_ids, is_clean


def analyze_m2(data: bytes) -> dict[str, Any]:
    """Read the collision arrays of one M2 file at the candidate header offsets.

    The arrays are `(count, offset)` pairs of u32 at 0xD8 (indices, u16 each), 0xE0 (positions, 12 bytes each) and 0xE8
    (face normals, 12 bytes each). Offsets are relative to the start of the MD20 block.

    Args:
        data: M2 file bytes.

    Returns:
        A dict with `magic`, `chunk_ids`, `version`, `md20_size`, the three `(count, offset)` pairs, the bound checks,
        and `scan` (per candidate pair position, whether the pair looks like a plausible u16 array). `error` is set
        when no MD20 block with a header of at least 0xF0 bytes exists.
    """
    result: dict[str, Any] = {"magic": bytes(data[:4]).decode("ascii", errors="replace")}
    md20, chunk_ids, is_clean = locate_md20(data)
    result["chunk_ids"] = chunk_ids
    result["chunks_clean"] = is_clean
    if md20 is None:
        result["error"] = "no_md20"
        return result
    size = len(md20)
    result["md20_size"] = size
    if size < M2_MIN_HEADER:
        result["error"] = "short_md20"
        return result
    result["version"] = struct.unpack_from("<I", md20, 4)[0]
    index_count, index_offset, pos_count, pos_offset, normal_count, normal_offset = struct.unpack_from(
        "<6I", md20, M2_COLLISION_OFFSET
    )
    result["indices"] = (index_count, index_offset)
    result["positions"] = (pos_count, pos_offset)
    result["normals"] = (normal_count, normal_offset)
    indices_inside = index_offset + index_count * 2 <= size and (index_count == 0 or index_offset > 0)
    positions_inside = pos_offset + pos_count * 12 <= size and (pos_count == 0 or pos_offset > 0)
    normals_inside = normal_offset + normal_count * 12 <= size and (normal_count == 0 or normal_offset > 0)
    result["indices_inside"] = indices_inside
    result["positions_inside"] = positions_inside
    result["normals_inside"] = normals_inside
    result["has_collision"] = index_count > 0
    result["triangle_multiple_of_3"] = index_count % 3 == 0
    result["normals_equal_triangles"] = index_count > 0 and normal_count * 3 == index_count
    max_index: int | None = None
    if indices_inside and 0 < index_count <= M2_MAX_ELEMENTS:
        values = struct.unpack_from(f"<{index_count}H", md20, index_offset)
        max_index = max(values)
    result["max_index"] = max_index
    result["indices_below_vertices"] = max_index is not None and max_index < pos_count
    scan: list[tuple[int, bool, bool]] = []
    for position in range(M2_SCAN_FIRST, M2_SCAN_LAST + 1, 4):
        count, offset = struct.unpack_from("<2I", md20, position)
        is_plausible = 0 < count <= M2_MAX_ELEMENTS and offset > position and offset + count * 2 <= size
        is_zero = count == 0 and offset == 0
        scan.append((position, is_plausible, is_zero))
    result["scan"] = scan
    return result


def classify_material(kind: str, material: int) -> str:
    """Name the class of a face material id.

    Args:
        kind: `MOPY` or `MPY2`.
        material: Material id.

    Returns:
        `ff` for 0xFF, `ffff` for 0xFFFF, else `other`.
    """
    if material == MPY2_MARKER:
        return "ffff"
    if material == MOPY_MARKER:
        return "ff"
    return "other"


def face_rules(flags: int, material: int, kind: str) -> tuple[bool, bool, bool]:
    """Evaluate the candidate collide rules for one face.

    Args:
        flags: Face flag value (u8 in MOPY, u16 in MPY2).
        material: Face material id.
        kind: `MOPY` or `MPY2`.

    Returns:
        `(tc_rule, ac_rule, marker)`. `tc_rule`: collision flag 0x08, or a render face (0x20 set and 0x04 clear).
        `ac_rule`: the first rule or material 0xFF. `marker`: the material is the collision-only marker of the format
        (0xFF in MOPY, 0xFFFF in MPY2).
    """
    is_render = bool(flags & FACE_FLAG_RENDER) and not flags & FACE_FLAG_DETAIL
    tc_rule = bool(flags & FACE_FLAG_COLLISION) or is_render
    ac_rule = tc_rule or material == MOPY_MARKER
    marker_value = MOPY_MARKER if kind == "MOPY" else MPY2_MARKER
    return tc_rule, ac_rule, material == marker_value


def face_pairs(kind: str, payload: bytes | memoryview) -> Counter:
    """Count the distinct `(flags, material)` pairs of a face attribute chunk.

    Args:
        kind: `MOPY` (2 bytes per face) or `MPY2` (4 bytes per face, two u16).
        payload: Chunk payload.

    Returns:
        A Counter keyed by `(flags, material)`.
    """
    data = bytes(payload)
    if kind == "MOPY":
        usable = len(data) // 2 * 2
        return Counter(zip(data[0:usable:2], data[1:usable:2]))
    usable = len(data) // 4 * 4
    return Counter(struct.iter_unpack("<HH", data[:usable]))


def liquid_tile_nibbles(mliq: bytes | memoryview) -> tuple[int, int] | None:
    """Find the legacy liquid type of the first and the last tile that holds liquid.

    Args:
        mliq: MLIQ payload.

    Returns:
        `(first, last)` low nibbles of the tile flag bytes whose nibble is not 0xF, or None when the payload is too
        short or no tile holds liquid.
    """
    if len(mliq) < MLIQ_HEADER.size:
        return None
    xverts, yverts, xtiles, ytiles = MLIQ_HEADER.unpack_from(mliq, 0)[:4]
    tile_count = xtiles * ytiles
    start = MLIQ_HEADER.size + xverts * yverts * 8
    if tile_count == 0 or tile_count > 1_000_000 or start + tile_count > len(mliq):
        return None
    nibbles = [byte & 0xF for byte in bytes(mliq[start : start + tile_count]) if byte & 0xF != MLIQ_NO_LIQUID_NIBBLE]
    if not nibbles:
        return None
    return nibbles[0], nibbles[-1]


def analyze_wmo_group(data: bytes) -> dict[str, Any]:
    """Read the facts of one WMO group file that the collision rule needs.

    Args:
        data: Group file bytes.

    Returns:
        A dict with `top_ids`, `sub_ids`, `flags`, `liquid`, `has_mliq`, `has_mobn`, `triangles` (from MOVI),
        `face_kind` (`MOPY`, `MPY2` or `none`), `pairs` (list of `(flags, material, faces)`), and `liquid_tiles`
        (`(first, last)` nibbles or None). `error` is set when the MOGP chunk is missing or short.
    """
    chunks, is_clean = chunks_lenient(data)
    result: dict[str, Any] = {"top_ids": [chunk_id for chunk_id, _ in chunks], "chunks_clean": is_clean}
    mogp = next((payload for chunk_id, payload in chunks if chunk_id == "MOGP"), None)
    if mogp is None:
        result["error"] = "no_mogp"
        return result
    if len(mogp) < MOGP_HEADER_SIZE:
        result["error"] = "short_mogp"
        return result
    result["flags"] = struct.unpack_from("<I", mogp, MOGP_FLAGS_OFFSET)[0]
    result["liquid"] = struct.unpack_from("<I", mogp, MOGP_LIQUID_OFFSET)[0]
    subs, sub_clean = chunks_lenient(mogp[MOGP_HEADER_SIZE:])
    result["sub_clean"] = sub_clean
    result["sub_ids"] = [chunk_id for chunk_id, _ in subs]
    first = {}
    for chunk_id, payload in subs:
        first.setdefault(chunk_id, payload)
    result["has_mliq"] = "MLIQ" in first
    result["has_mobn"] = "MOBN" in first
    movi = first.get("MOVI")
    result["triangles"] = len(movi) // 6 if movi is not None else 0
    pairs: Counter = Counter()
    kind = "none"
    if "MPY2" in first:
        kind = "MPY2"
        pairs = face_pairs("MPY2", first["MPY2"])
    elif "MOPY" in first:
        kind = "MOPY"
        pairs = face_pairs("MOPY", first["MOPY"])
    result["face_kind"] = kind
    result["pairs"] = [(flags, material, count) for (flags, material), count in sorted(pairs.items())]
    result["liquid_tiles"] = liquid_tile_nibbles(first["MLIQ"]) if "MLIQ" in first else None
    return result


def analyze_wmo_root(data: bytes) -> dict[str, Any]:
    """Read the facts of one WMO root file that the doodad rules need.

    Args:
        data: Root file bytes.

    Returns:
        A dict with `flags`, `groups`, `doodad_names`, `doodad_defs`, `doodad_sets`, `lod_count`, the chunk presence
        flags `has_modn`, `has_modi`, `has_mods`, `has_modd`, the chunk record counts, `name_mode` (`file_ids`,
        `name_table` or `none`), `modd_names_in_range`, and `lod0_group_fdids` (the first `groups` GFID entries).
        `error` is set when MOHD is missing or short.
    """
    chunks, is_clean = chunks_lenient(data)
    first: dict[str, memoryview] = {}
    for chunk_id, payload in chunks:
        first.setdefault(chunk_id, payload)
    result: dict[str, Any] = {"chunks_clean": is_clean}
    mohd = first.get("MOHD")
    if mohd is None or len(mohd) < MOHD_SIZE:
        result["error"] = "no_mohd"
        return result
    counts = struct.unpack_from("<9I", mohd, 0)
    result["materials"] = counts[0]
    result["groups"] = counts[1]
    result["doodad_names"] = counts[4]
    result["doodad_defs"] = counts[5]
    result["doodad_sets"] = counts[6]
    flags, lod_count = struct.unpack_from("<2H", mohd, 60)
    result["flags"] = flags
    result["lod_count"] = lod_count
    modi = first.get("MODI")
    modn = first.get("MODN")
    mods = first.get("MODS")
    modd = first.get("MODD")
    result["has_modi"] = modi is not None
    result["has_modn"] = modn is not None
    result["has_mods"] = mods is not None
    result["has_modd"] = modd is not None
    result["modi_entries"] = len(modi) // 4 if modi is not None else 0
    result["modn_bytes"] = len(modn) if modn is not None else 0
    result["mods_records"] = len(mods) // 32 if mods is not None else 0
    result["modd_records"] = len(modd) // 40 if modd is not None else 0
    if modi is not None and len(modi) > 0:
        result["name_mode"] = "file_ids"
    elif modn is not None and len(modn) > 0:
        result["name_mode"] = "name_table"
    else:
        result["name_mode"] = "none"
    in_range = True
    limit = result["modi_entries"] if result["name_mode"] == "file_ids" else result["modn_bytes"]
    if modd is not None:
        for index in range(result["modd_records"]):
            name_field = struct.unpack_from("<I", modd, index * 40)[0] & 0xFFFFFF
            if name_field >= limit:
                in_range = False
                break
    result["modd_names_in_range"] = in_range
    gfid = first.get("GFID")
    group_count = result["groups"]
    fdids: list[int] = []
    if gfid is not None:
        entries = len(gfid) // 4
        fdids = [value for value in struct.unpack_from(f"<{entries}I", gfid, 0)[:group_count] if value]
    result["lod0_group_fdids"] = fdids
    return result


class ModelStats:
    """Accumulates the M2 and WMO counters."""

    def __init__(self) -> None:
        """Create empty counters."""
        self.m2_files = 0
        self.m2_errors: Counter = Counter()
        self.m2_magic: Counter = Counter()
        self.m2_versions: Counter = Counter()
        self.m2_chunk_ids: Counter = Counter()
        self.m2_with_collision = 0
        self.m2_zero_collision = 0
        self.m2_checks: Counter = Counter()
        self.m2_scan_plausible: Counter = Counter()
        self.m2_scan_zero: Counter = Counter()
        self.m2_index_counts: list[int] = []
        self.wmo_groups = 0
        self.wmo_group_errors: Counter = Counter()
        self.group_top_ids: Counter = Counter()
        self.group_sub_ids_files: Counter = Counter()
        self.group_sub_ids_total: Counter = Counter()
        self.group_flag_bits: Counter = Counter()
        self.group_skip: Counter = Counter()
        self.group_bsp_vs_mobn: Counter = Counter()
        self.group_liquid: Counter = Counter()
        self.group_face_kinds: Counter = Counter()
        self.group_pairs: Counter = Counter()
        self.group_rules: Counter = Counter()
        self.group_face_mismatch = 0
        self.group_no_triangles: Counter = Counter()
        self.group_liquid15: Counter = Counter()
        self.wmo_roots = 0
        self.root_errors: Counter = Counter()
        self.root_flag_bits: Counter = Counter()
        self.root_flag_values: Counter = Counter()
        self.root_name_mode: Counter = Counter()
        self.root_presence: Counter = Counter()
        self.root_set_counts: list[int] = []
        self.root_def_counts: list[int] = []
        self.root_name_counts: list[int] = []
        self.root_lod_counts: Counter = Counter()
        self.root_count_mismatch: Counter = Counter()
        self.root_names_out_of_range = 0

    def add_m2(self, data: bytes) -> None:
        """Count one M2 file.

        Args:
            data: M2 file bytes.
        """
        self.m2_files += 1
        info = analyze_m2(data)
        self.m2_magic[info["magic"]] += 1
        for chunk_id in info["chunk_ids"]:
            self.m2_chunk_ids[chunk_id] += 1
        if "error" in info:
            self.m2_errors[info["error"]] += 1
            return
        self.m2_versions[info["version"]] += 1
        for position, is_plausible, is_zero in info["scan"]:
            if is_plausible:
                self.m2_scan_plausible[position] += 1
            if is_zero:
                self.m2_scan_zero[position] += 1
        for name in ("indices_inside", "positions_inside", "normals_inside", "triangle_multiple_of_3"):
            if info[name]:
                self.m2_checks[name] += 1
        if info["has_collision"]:
            self.m2_with_collision += 1
            self.m2_index_counts.append(info["indices"][0])
            for name in ("indices_below_vertices", "normals_equal_triangles"):
                if info[name]:
                    self.m2_checks[f"with_collision_{name}"] += 1
            all_ok = (
                info["indices_inside"]
                and info["positions_inside"]
                and info["normals_inside"]
                and info["triangle_multiple_of_3"]
                and info["indices_below_vertices"]
            )
            if all_ok:
                self.m2_checks["with_collision_all_bounds_ok"] += 1
        else:
            self.m2_zero_collision += 1

    def add_group(self, data: bytes) -> None:
        """Count one WMO group file.

        Args:
            data: Group file bytes.
        """
        self.wmo_groups += 1
        info = analyze_wmo_group(data)
        for chunk_id in info["top_ids"]:
            self.group_top_ids[chunk_id] += 1
        if "error" in info:
            self.wmo_group_errors[info["error"]] += 1
            return
        for chunk_id in info["sub_ids"]:
            self.group_sub_ids_total[chunk_id] += 1
        for chunk_id in set(info["sub_ids"]):
            self.group_sub_ids_files[chunk_id] += 1
        flags = info["flags"]
        for bit in range(32):
            if flags & (1 << bit):
                self.group_flag_bits[bit] += 1
        if flags & GROUP_FLAG_UNREACHABLE:
            self.group_skip["flag_0x80"] += 1
        if flags & GROUP_FLAG_ANTIPORTAL:
            self.group_skip["flag_0x4000000"] += 1
        self.group_bsp_vs_mobn[(bool(flags & GROUP_FLAG_BSP), info["has_mobn"])] += 1
        if info["triangles"] == 0:
            self.group_no_triangles["groups_without_movi_triangles"] += 1
            if info["has_mobn"]:
                self.group_no_triangles["groups_without_movi_triangles_with_mobn"] += 1
        self.group_liquid[(info["liquid"], info["has_mliq"])] += 1
        if info["liquid"] == 15 and info["liquid_tiles"] is not None:
            first, last = info["liquid_tiles"]
            self.group_liquid15["first_equals_last" if first == last else "first_differs_from_last"] += 1
            self.group_liquid15[f"first={first},last={last}"] += 1
        kind = info["face_kind"]
        self.group_face_kinds[kind] += 1
        faces = 0
        for face_flags, material, count in info["pairs"]:
            faces += count
            self.group_pairs[(kind, face_flags, classify_material(kind, material))] += count
            tc_rule, ac_rule, marker = face_rules(face_flags, material, kind)
            self.group_rules["faces"] += count
            if tc_rule:
                self.group_rules["tc_rule"] += count
            if ac_rule:
                self.group_rules["ac_rule"] += count
            if marker:
                self.group_rules["marker_material"] += count
            if tc_rule and marker:
                self.group_rules["tc_and_marker"] += count
            if marker and not tc_rule:
                self.group_rules["marker_only"] += count
            if tc_rule and not marker:
                self.group_rules["tc_only"] += count
        if kind != "none" and faces != info["triangles"]:
            self.group_face_mismatch += 1

    def add_root(self, data: bytes) -> list[int]:
        """Count one WMO root file.

        Args:
            data: Root file bytes.

        Returns:
            The level-of-detail-0 group FileDataIDs of the root.
        """
        self.wmo_roots += 1
        info = analyze_wmo_root(data)
        if "error" in info:
            self.root_errors[info["error"]] += 1
            return []
        flags = info["flags"]
        self.root_flag_values[flags] += 1
        for bit in range(16):
            if flags & (1 << bit):
                self.root_flag_bits[bit] += 1
        self.root_name_mode[info["name_mode"]] += 1
        for name in ("has_modi", "has_modn", "has_mods", "has_modd"):
            if info[name]:
                self.root_presence[name] += 1
        self.root_set_counts.append(info["doodad_sets"])
        self.root_def_counts.append(info["doodad_defs"])
        self.root_name_counts.append(info["doodad_names"])
        self.root_lod_counts[info["lod_count"]] += 1
        if info["mods_records"] != info["doodad_sets"]:
            self.root_count_mismatch["mods_records_vs_mohd_sets"] += 1
        if info["modd_records"] != info["doodad_defs"]:
            self.root_count_mismatch["modd_records_vs_mohd_defs"] += 1
        if info["has_modi"] and info["modi_entries"] != info["doodad_names"]:
            self.root_count_mismatch["modi_entries_vs_mohd_names"] += 1
        if not info["modd_names_in_range"]:
            self.root_names_out_of_range += 1
        return list(info["lod0_group_fdids"])

    def to_json(self) -> dict[str, Any]:
        """Build the JSON-serializable counters.

        Returns:
            The result sections `m2`, `wmo_groups` and `wmo_roots`.
        """
        indices = sorted(self.m2_index_counts)
        scan_rows = [
            [position, self.m2_scan_plausible.get(position, 0), self.m2_scan_zero.get(position, 0)]
            for position in range(M2_SCAN_FIRST, M2_SCAN_LAST + 1, 4)
        ]
        m2 = {
            "files": self.m2_files,
            "errors": histogram(self.m2_errors),
            "magic_counts": histogram(self.m2_magic),
            "md20_version_counts": histogram(self.m2_versions),
            "top_level_chunk_counts": histogram(self.m2_chunk_ids),
            "with_collision_triangles": self.m2_with_collision,
            "with_zero_collision_triangles": self.m2_zero_collision,
            "share_with_zero_collision": (self.m2_zero_collision / self.m2_files) if self.m2_files else None,
            "checks_all_files": histogram(
                Counter({k: v for k, v in self.m2_checks.items() if not k.startswith("with_collision_")})
            ),
            "checks_models_with_collision": histogram(
                Counter(
                    {k[len("with_collision_") :]: v for k, v in self.m2_checks.items() if k.startswith("with_collision_")}
                )
            ),
            "collision_index_count_min": indices[0] if indices else None,
            "collision_index_count_median": indices[len(indices) // 2] if indices else None,
            "collision_index_count_max": indices[-1] if indices else None,
            "scan_rows_position_plausible_zero": scan_rows,
            "offsets_read": "0xD8 indices (u16), 0xE0 positions (vec3), 0xE8 normals (vec3); (count, offset) pairs",
        }
        pair_rows = [
            [kind, flags, material_class, count]
            for (kind, flags, material_class), count in sorted(self.group_pairs.items())
        ]
        wmo_groups = {
            "files": self.wmo_groups,
            "errors": histogram(self.wmo_group_errors),
            "top_level_chunk_file_counts": histogram(self.group_top_ids),
            "subchunk_file_counts": histogram(self.group_sub_ids_files),
            "subchunk_total_counts": histogram(self.group_sub_ids_total),
            "face_attribute_chunk": histogram(self.group_face_kinds),
            "group_flag_bit_counts": histogram(self.group_flag_bits),
            "groups_with_skip_flags": histogram(self.group_skip),
            "bsp_flag_0x1_vs_mobn_present": histogram(self.group_bsp_vs_mobn),
            "groups_without_triangles": histogram(self.group_no_triangles),
            "group_liquid_field_value_and_has_mliq": histogram(self.group_liquid),
            "legacy_type_of_group_liquid_15": histogram(self.group_liquid15, cap=30),
            "face_pair_rows_kind_flags_material_class_faces": pair_rows,
            "faces_kept_by_rule": histogram(self.group_rules),
            "groups_where_face_count_differs_from_movi": self.group_face_mismatch,
            "rule_tc": "collision flag 0x08, or render (0x20 set, 0x04 clear)",
            "rule_ac": "rule_tc or material 0xFF",
            "marker_material": "0xFF in MOPY, 0xFFFF in MPY2",
        }
        wmo_roots = {
            "files": self.wmo_roots,
            "errors": histogram(self.root_errors),
            "mohd_flag_bit_counts": histogram(self.root_flag_bits),
            "mohd_flag_value_counts": histogram(self.root_flag_values, as_hex=True),
            "doodad_name_mode": histogram(self.root_name_mode),
            "chunk_presence": histogram(self.root_presence),
            "lod_count_values": histogram(self.root_lod_counts),
            "doodad_sets": summarize_counts(self.root_set_counts),
            "doodad_defs": summarize_counts(self.root_def_counts),
            "doodad_names": summarize_counts(self.root_name_counts),
            "count_mismatches": histogram(self.root_count_mismatch),
            "roots_with_doodad_name_index_out_of_range": self.root_names_out_of_range,
        }
        return {"m2": m2, "wmo_groups": wmo_groups, "wmo_roots": wmo_roots}


def summarize_counts(values: list[int]) -> dict[str, Any]:
    """Summarize a list of counts.

    Args:
        values: One count per file.

    Returns:
        Number of files, sum, min, max and the number of files with a zero count.
    """
    summary = {
        "files": len(values),
        "sum": sum(values),
        "min": min(values) if values else None,
        "max": max(values) if values else None,
        "zero": sum(1 for value in values if value == 0),
    }
    return summary


def collect_placements(
    storage: Any, tiles: list[Any], failures: Counter, deadline: Deadline
) -> tuple[list[int], list[int], Counter]:
    """Read the `_obj0` ADTs of the sampled tiles and list the placed models.

    Args:
        storage: Open `CascStorage`.
        tiles: Sampled tiles.
        failures: Receives read failures.
        deadline: Time budget.

    Returns:
        `(wmo_root_fdids, m2_fdids, counts)`, both lists sorted and distinct. `counts` holds the placement totals and
        how many placements name their model by path instead of FileDataID.
    """
    obj0_fdids = list(dict.fromkeys(tile.obj0_adt for tile in tiles if tile.obj0_adt))
    wmo: set[int] = set()
    m2: set[int] = set()
    counts: Counter = Counter()
    for _fdid, data in read_batch(storage, obj0_fdids, failures, deadline):
        if data is None:
            continue
        counts["obj0_files_read"] += 1
        modf, mddf, _chunk_ids, _clean = read_obj0_placements(data)
        for name_id, _unique, flags, _set, _name_set, _scale in modf:
            counts["modf_records"] += 1
            if flags & MODF_FLAG_FDID_NAME:
                wmo.add(name_id)
            else:
                counts["modf_named_by_path"] += 1
        for name_id, _unique, _scale, flags in mddf:
            counts["mddf_records"] += 1
            if flags & MDDF_FLAG_FDID_NAME:
                m2.add(name_id)
            else:
                counts["mddf_named_by_path"] += 1
    return sorted(wmo), sorted(m2), counts


def run(
    storage: Any, limit: int, tile_limit: int, seed: int, wdt_fdids: dict[int, int], deadline: Deadline
) -> dict[str, Any] | None:
    """Sample tiles, then models, then measure them.

    Args:
        storage: Open `CascStorage`.
        limit: Cap on WMO roots, WMO groups and M2 files, each.
        tile_limit: Number of tiles to sample for the placements.
        seed: Random seed.
        wdt_fdids: Map id to WDT FileDataID.
        deadline: Time budget.

    Returns:
        The result document, or None when no tile could be sampled.
    """
    failures: Counter = Counter()
    tile_index = load_tile_index(storage, wdt_fdids, failures, deadline)
    tiles, adjacent_pairs = sample_tiles(tile_index, tile_limit, seed)
    if not tiles:
        return None
    wmo_fdids, m2_fdids, placement_counts = collect_placements(storage, tiles, failures, deadline)
    rng = random.Random(seed)
    chosen_roots = sorted(rng.sample(wmo_fdids, min(limit, len(wmo_fdids))))
    chosen_m2 = sorted(rng.sample(m2_fdids, min(limit, len(m2_fdids))))
    stats = ModelStats()
    group_pool: list[int] = []
    m2_failures: Counter = Counter()
    root_failures: Counter = Counter()
    root_set = set(chosen_roots)
    for fdid, data in read_batch(storage, [*chosen_roots, *chosen_m2], failures, deadline):
        if data is None:
            (root_failures if fdid in root_set else m2_failures)["unreadable"] += 1
            continue
        if fdid in root_set:
            group_pool.extend(stats.add_root(data))
        else:
            stats.add_m2(data)
    pool = sorted(set(group_pool))
    chosen_groups = sorted(rng.sample(pool, min(limit, len(pool))))
    group_failures: Counter = Counter()
    for _fdid, data in read_batch(storage, chosen_groups, failures, deadline):
        if data is None:
            group_failures["unreadable"] += 1
            continue
        stats.add_group(data)
    document = {
        "probe": "models",
        "build": storage.build,
        "seed": seed,
        "limit": limit,
        "tiles_sampled": len(tiles),
        "adjacent_tile_pairs": adjacent_pairs,
        "maps_sampled": len({tile.map_id for tile in tiles}),
        "placements": histogram(placement_counts),
        "distinct_wmo_roots_placed": len(wmo_fdids),
        "distinct_m2_placed": len(m2_fdids),
        "wmo_roots_sampled": len(chosen_roots),
        "m2_sampled": len(chosen_m2),
        "wmo_group_pool": len(pool),
        "wmo_groups_sampled": len(chosen_groups),
        "unreadable": {
            "wmo_roots": root_failures.get("unreadable", 0),
            "m2": m2_failures.get("unreadable", 0),
            "wmo_groups": group_failures.get("unreadable", 0),
        },
        "read_failures": histogram(failures),
        "stopped_by_deadline": failures.get("deadline", 0) > 0 or deadline.expired(),
    }
    document.update(stats.to_json())
    return document


def main(argv: list[str] | None = None) -> int:
    """Command-line entry point.

    Args:
        argv: Arguments (defaults to `sys.argv`).

    Returns:
        The exit code.
    """
    parser = build_parser("Probe M2 collision headers and WMO collision data on a seeded sample.", DEFAULT_LIMIT)
    parser.add_argument("--tiles", type=int, default=DEFAULT_TILES, help=f"tiles to sample (default: {DEFAULT_TILES})")
    parser.add_argument(
        "--wdt", action="append", default=[], metavar="MAP=FDID", help="add or replace a map's WDT FileDataID"
    )
    args = parser.parse_args(argv)
    try:
        overrides = parse_wdt_overrides(args.wdt)
    except ValueError as exc:
        eprint(f"bad --wdt: {exc}")
        return 2
    wdt_fdids = {**DEFAULT_WDT_FDIDS, **overrides}
    deadline = Deadline(args.max_seconds)
    try:
        storage = open_storage(args.wow_root, args.product)
    except (OSError, WowReadError) as exc:
        eprint(f"cannot open storage: {type(exc).__name__}")
        return EXIT_STORAGE
    try:
        with storage:
            document = run(storage, args.limit, args.tiles, args.seed, wdt_fdids, deadline)
    except (OSError, WowReadError) as exc:
        eprint(f"probe failed: {type(exc).__name__}")
        return EXIT_FAILURE
    if document is None:
        eprint("no tile could be sampled (no WDT readable)")
        return EXIT_NO_DATA
    try:
        write_json(args.out, document)
    except OSError as exc:
        eprint(f"cannot write output: {type(exc).__name__}")
        return EXIT_OUTPUT
    print(
        f"build {document['build']}: {document['m2']['files']} M2, {document['wmo_roots']['files']} WMO roots, "
        f"{document['wmo_groups']['files']} WMO groups from {document['tiles_sampled']} tiles"
    )
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
