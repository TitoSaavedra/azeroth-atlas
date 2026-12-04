"""Read-only probe of MH2O liquid instances, LiquidObject.db2, and river flow in WoW Forever.

Usage:
    uv run --project importer python .me/research/liquid-types/scripts/probe_river_flow.py \
        "G:/BattleNet/World of Warcraft" \
        [--listfile C:/Users/TitoS/AppData/Local/Temp/wowmap-research/community-listfile.csv]
"""

from __future__ import annotations

import argparse
import math
import re
import struct
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

from wowread.listfile import Listfile
from wowread.storage import CascStorage
from wowread.wdt import iter_chunks, maid_index, parse_maid

STANDARD_LIQUID_TYPE_FDID = 1371380
STANDARD_LIQUID_OBJECT_FDID = 1308058
DEFAULT_LISTFILE_PATH = Path(r"C:\Users\TitoS\AppData\Local\Temp\wowmap-research\community-listfile.csv")

CHUNKS_PER_SIDE = 16
TILES_PER_CHUNK_SIDE = 8
CELLS_PER_ADT_SIDE = CHUNKS_PER_SIDE * TILES_PER_CHUNK_SIDE

_MAIN_HEADER_AFTER_SCHEMA = struct.Struct("<9I2H7I")
_SECTION_HEADER = struct.Struct("<Q8I")
_FIELD_INFO = struct.Struct("<hh")
_FIELD_STORAGE_INFO = struct.Struct("<HH5I")

_MH2O_CHUNK_HEADER = struct.Struct("<3I")
_MH2O_INSTANCE = struct.Struct("<HHffBBBBII")
_EXISTS_BITMAP = struct.Struct("<Q")


@dataclass(frozen=True, slots=True)
class LiquidTypeFull:
    """Extended `LiquidType.db2` record including `Float[38]` and `col20`."""

    liquid_id: int
    name: str
    textures: tuple[str, ...]
    flags: int
    sound_bank: int
    sound_id: int
    spell_id: int
    particle_scale: float
    particle_movement: int
    particle_tex_slots: int
    material_id: int
    minimap_static_col: int
    frame_count_texture: tuple[int, ...]
    colors: tuple[int, ...]
    floats38: tuple[float, ...]
    ints4: tuple[int, ...]
    floats4_col20: tuple[float, ...]


@dataclass(frozen=True, slots=True)
class LiquidObjectRow:
    """Decoded `LiquidObject.db2` record."""

    object_id: int
    flow_direction: float
    flow_speed: float
    liquid_type_id: int
    fishable: bool
    reflection: bool


@dataclass(frozen=True, slots=True)
class Mh2oInstanceInfo:
    """Parsed `SMLiquidInstance` plus decoded vertex/flow metrics."""

    adt_x: int
    adt_y: int
    chunk_x: int
    chunk_y: int
    layer: int
    liquid_type: int
    liquid_object_or_lvf: int
    min_height: float
    max_height: float
    x_off: int
    y_off: int
    width: int
    height: int
    has_exists_bitmap: bool
    active_cells: int
    has_vertex_data: bool
    vertex_bytes: int
    bytes_per_vertex: float
    inferred_lvf: int | None
    active_h_min: float | None
    active_h_max: float | None
    active_h_mean: float | None
    grad_dh_dx: float | None
    grad_dh_dy: float | None
    uv_range_u: tuple[int, int] | None
    uv_range_v: tuple[int, int] | None


def _read_bits(record_bytes: bytes, bit_offset: int, bit_size: int, *, signed: bool = False) -> int:
    """Extract an integer bitfield from a little-endian DB2 record buffer.

    Args:
        record_bytes: Raw bytes of one record.
        bit_offset: Starting bit offset within the record.
        bit_size: Bit width of the field.
        signed: Whether to sign-extend the extracted integer.

    Returns:
        Extracted integer value.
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
    """Resolve an inline WDC5 string offset into the section string table.

    Args:
        data: Full DB2 file bytes.
        record_base: Byte offset of the section records.
        record_index: Zero-based record index within the section.
        record_size: Fixed size of each record in bytes.
        field_byte_offset: Byte offset of the string field in the record.
        stored_offset: Inline offset stored in the record field.

    Returns:
        Decoded UTF-8 string, or empty string when `stored_offset == 0`.
    """
    if stored_offset == 0:
        return ""
    pos = record_base + record_index * record_size + field_byte_offset + stored_offset
    if pos < 0 or pos >= len(data):
        return f"<invalid:{stored_offset}>"
    end = data.index(b"\x00", pos)
    return data[pos:end].decode("utf-8", errors="replace")


def _parse_wdc5_tables(
    data: bytes,
) -> tuple[
    tuple[int, ...],
    tuple[int, ...],
    list[tuple[int, int, int, int, int, int, int]],
    dict[int, bytes],
    int,
]:
    """Parse common WDC5 header, section 0, field storage info, and pallets.

    Args:
        data: Raw WDC5 DB2 file bytes.

    Returns:
        Tuple of `(main_vals, section0_vals, fsi_list, pallets, record_base)`.

    Raises:
        ValueError: If magic is not `WDC5`, section count != 1, or section is encrypted.
    """
    if data[:4] != b"WDC5":
        raise ValueError(f"Expected WDC5 magic, got {data[:4]!r}")
    main_vals = _MAIN_HEADER_AFTER_SCHEMA.unpack_from(data, 136)
    record_count, field_count, record_size = main_vals[0], main_vals[1], main_vals[2]
    fsi_size, common_size, _, section_count = main_vals[14], main_vals[15], main_vals[16], main_vals[17]
    if section_count != 1:
        raise ValueError(f"Expected 1 section, got {section_count}")

    offset = 136 + _MAIN_HEADER_AFTER_SCHEMA.size
    sec_vals = _SECTION_HEADER.unpack_from(data, offset)
    offset += _SECTION_HEADER.size
    if sec_vals[0] != 0:
        raise ValueError(f"Section 0 is encrypted: {sec_vals[0]:#x}")

    offset += field_count * _FIELD_INFO.size
    fsi_list = [_FIELD_STORAGE_INFO.unpack_from(data, offset + i * _FIELD_STORAGE_INFO.size) for i in range(fsi_size // 24)]
    offset += fsi_size + common_size

    pallets: dict[int, bytes] = {}
    p_cursor = offset
    for idx, fsi in enumerate(fsi_list):
        if fsi[3] in (3, 4):
            pallets[idx] = data[p_cursor : p_cursor + fsi[2]]
            p_cursor += fsi[2]

    _ = (record_count, record_size)
    return main_vals, sec_vals, fsi_list, pallets, sec_vals[1]


def parse_liquid_type_full(data: bytes) -> dict[int, LiquidTypeFull]:
    """Parse all rows of `LiquidType.db2` including all 38 floats and col20.

    Args:
        data: Raw bytes of `dbfilesclient/liquidtype.db2`.

    Returns:
        Mapping from `liquid_id` to `LiquidTypeFull`.
    """
    main_vals, sec_vals, fsi_list, pallets, rec_base = _parse_wdc5_tables(data)
    record_count, record_size = main_vals[0], main_vals[2]
    str_size = sec_vals[3]
    id_off = rec_base + record_count * record_size + str_size
    ids = struct.unpack_from(f"<{record_count}I", data, id_off)

    out: dict[int, LiquidTypeFull] = {}
    for rec_idx, lid in enumerate(ids):
        rb = data[rec_base + rec_idx * record_size : rec_base + (rec_idx + 1) * record_size]
        name = _read_inline_string(data, rec_base, rec_idx, record_size, 0, struct.unpack_from("<I", rb, 0)[0])
        textures = tuple(
            _read_inline_string(data, rec_base, rec_idx, record_size, 4 + t_i * 4, struct.unpack_from("<I", rb, 4 + t_i * 4)[0])
            for t_i in range(6)
        )

        def scalar(col: int, *, signed: bool = False) -> int:
            f = fsi_list[col]
            v = _read_bits(rb, f[0], f[1], signed=signed)
            if f[3] == 3:
                return struct.unpack_from("<I", pallets[col], v * 4)[0]
            return v

        def scalar_float(col: int) -> float:
            return struct.unpack("<f", struct.pack("<I", scalar(col)))[0]

        def arr_u32(col: int, count: int) -> tuple[int, ...]:
            f = fsi_list[col]
            idx = _read_bits(rb, f[0], f[1])
            return struct.unpack_from(f"<{count}I", pallets[col], idx * count * 4)

        def arr_f32(col: int, count: int) -> tuple[float, ...]:
            f = fsi_list[col]
            idx = _read_bits(rb, f[0], f[1])
            return struct.unpack_from(f"<{count}f", pallets[col], idx * count * 4)

        out[lid] = LiquidTypeFull(
            liquid_id=lid,
            name=name,
            textures=textures,
            flags=scalar(2),
            sound_bank=scalar(3),
            sound_id=scalar(4),
            spell_id=scalar(5),
            particle_scale=scalar_float(11),
            particle_movement=scalar(12),
            particle_tex_slots=scalar(13),
            material_id=scalar(14),
            minimap_static_col=scalar(15),
            frame_count_texture=arr_u32(16, 6),
            colors=arr_u32(17, 3),
            floats38=arr_f32(18, 38),
            ints4=arr_u32(19, 4),
            floats4_col20=arr_f32(20, 4),
        )
    return out


def parse_liquid_object_db2(data: bytes) -> dict[int, LiquidObjectRow]:
    """Parse all rows of `LiquidObject.db2`.

    Args:
        data: Raw bytes of `dbfilesclient/liquidobject.db2`.

    Returns:
        Mapping from `object_id` to `LiquidObjectRow`.
    """
    main_vals, sec_vals, fsi_list, pallets, rec_base = _parse_wdc5_tables(data)
    record_count, record_size = main_vals[0], main_vals[2]
    str_size = sec_vals[3]
    id_off = rec_base + record_count * record_size + str_size
    ids = struct.unpack_from(f"<{record_count}I", data, id_off)

    out: dict[int, LiquidObjectRow] = {}
    for rec_idx, oid in enumerate(ids):
        rb = data[rec_base + rec_idx * record_size : rec_base + (rec_idx + 1) * record_size]
        flow_dir = struct.unpack_from("<f", pallets[0], _read_bits(rb, fsi_list[0][0], fsi_list[0][1]) * 4)[0]
        flow_speed = struct.unpack_from("<f", pallets[1], _read_bits(rb, fsi_list[1][0], fsi_list[1][1]) * 4)[0]
        # Pallet[2] stores uint16 LiquidTypeID in low 16 bits of 4-byte slot.
        raw_lt = struct.unpack_from("<I", pallets[2], _read_bits(rb, fsi_list[2][0], fsi_list[2][1]) * 4)[0]
        fishable = bool(_read_bits(rb, fsi_list[3][0], fsi_list[3][1]))
        reflection = bool(_read_bits(rb, fsi_list[4][0], fsi_list[4][1]))
        out[oid] = LiquidObjectRow(
            object_id=oid,
            flow_direction=flow_dir,
            flow_speed=flow_speed,
            liquid_type_id=raw_lt & 0xFFFF,
            fishable=fishable,
            reflection=reflection,
        )
    return out


def _fit_plane_gradient(points: list[tuple[float, float, float]]) -> tuple[float, float] | None:
    """Fit `h(x, y) = a*x + b*y + c` by least squares on `(vx, vy, h)` points.

    Args:
        points: List of `(vx, vy, height)` where `vx`, `vy` are in tile units (`+x` East, `+y` South).

    Returns:
        Tuple `(dh_dx, dh_dy)` in yards-per-tile, or `None` if fewer than 3 non-collinear points.
    """
    n = len(points)
    if n < 3:
        return None
    mx = sum(p[0] for p in points) / n
    my = sum(p[1] for p in points) / n
    mh = sum(p[2] for p in points) / n
    sxx = sum((p[0] - mx) ** 2 for p in points)
    syy = sum((p[1] - my) ** 2 for p in points)
    sxy = sum((p[0] - mx) * (p[1] - my) for p in points)
    sxh = sum((p[0] - mx) * (p[2] - mh) for p in points)
    syh = sum((p[1] - my) * (p[2] - mh) for p in points)
    det = sxx * syy - sxy * sxy
    if abs(det) < 1e-9:
        return None
    dh_dx = (sxh * syy - syh * sxy) / det
    dh_dy = (syh * sxx - sxh * sxy) / det
    return dh_dx, dh_dy


def parse_mh2o_instances(mh2o_payload: bytes | memoryview, adt_x: int, adt_y: int) -> list[Mh2oInstanceInfo]:
    """Parse every `SMLiquidInstance` and its vertex data from one `MH2O` payload.

    Args:
        mh2o_payload: Raw `MH2O` chunk payload (excluding 8-byte chunk header).
        adt_x: ADT X coordinate (`0..63`, West -> East).
        adt_y: ADT Y coordinate (`0..63`, North -> South).

    Returns:
        List of `Mh2oInstanceInfo` for all layers across the 256 MCNK chunks.
    """
    mv = memoryview(mh2o_payload)
    if len(mv) < 256 * _MH2O_CHUNK_HEADER.size:
        return []

    raw_instances: list[tuple[int, int, int, int, int, float, float, int, int, int, int, int, int]] = []
    block_starts: set[int] = {len(mv)}

    for chunk_idx in range(256):
        off_inst, layer_count, off_attr = _MH2O_CHUNK_HEADER.unpack_from(mv, chunk_idx * 12)
        if off_inst:
            block_starts.add(off_inst)
        if off_attr:
            block_starts.add(off_attr)
        cx, cy = chunk_idx % CHUNKS_PER_SIDE, chunk_idx // CHUNKS_PER_SIDE
        for layer in range(layer_count):
            inst_at = off_inst + layer * _MH2O_INSTANCE.size
            if inst_at + _MH2O_INSTANCE.size > len(mv):
                continue
            lt, lvf, minh, maxh, xo, yo, w, h, ex, vert = _MH2O_INSTANCE.unpack_from(mv, inst_at)
            if ex:
                block_starts.add(ex)
            if vert:
                block_starts.add(vert)
            raw_instances.append((cx, cy, layer, lt, lvf, minh, maxh, xo, yo, w, h, ex, vert))

    sorted_starts = sorted(block_starts)
    next_start = {sorted_starts[i]: sorted_starts[i + 1] for i in range(len(sorted_starts) - 1)}

    results: list[Mh2oInstanceInfo] = []
    for cx, cy, layer, lt, lvf, minh, maxh, xo, yo, w, h, ex, vert in raw_instances:
        mask: int | None = None
        if ex and ex + 8 <= len(mv):
            (mask,) = _EXISTS_BITMAP.unpack_from(mv, ex)

        active_tiles: list[tuple[int, int]] = []
        for ty in range(yo, yo + h):
            for tx in range(xo, xo + w):
                if mask is not None and not ((mask >> (ty * TILES_PER_CHUNK_SIDE + tx)) & 1):
                    continue
                active_tiles.append((tx, ty))

        active_verts: set[tuple[int, int]] = set()
        for tx, ty in active_tiles:
            lx, ly = tx - xo, ty - yo
            active_verts.add((lx, ly))
            active_verts.add((lx + 1, ly))
            active_verts.add((lx, ly + 1))
            active_verts.add((lx + 1, ly + 1))

        nv = (w + 1) * (h + 1)
        vert_bytes = (next_start[vert] - vert) if vert and vert in next_start else 0
        bpv = (vert_bytes / nv) if (vert and nv > 0) else 0.0

        inferred_lvf: int | None = None
        if lvf < 42:
            inferred_lvf = lvf
        elif vert and nv > 0 and vert_bytes % nv == 0:
            ratio = vert_bytes // nv
            inferred_lvf = {5: 0, 8: 1, 1: 2, 9: 3}.get(ratio)

        active_h_min: float | None = None
        active_h_max: float | None = None
        active_h_mean: float | None = None
        grad_dx: float | None = None
        grad_dy: float | None = None
        uv_range_u: tuple[int, int] | None = None
        uv_range_v: tuple[int, int] | None = None

        if vert and nv > 0 and inferred_lvf in (0, 1, 3) and vert + nv * 4 <= len(mv):
            heights = struct.unpack_from(f"<{nv}f", mv, vert)
            pts: list[tuple[float, float, float]] = []
            for vx, vy in active_verts:
                idx = vy * (w + 1) + vx
                if 0 <= idx < nv:
                    hv = heights[idx]
                    if math.isfinite(hv):
                        pts.append((float(vx), float(vy), hv))
            if pts:
                hs = [p[2] for p in pts]
                active_h_min = min(hs)
                active_h_max = max(hs)
                active_h_mean = sum(hs) / len(hs)
                grad = _fit_plane_gradient(pts)
                if grad is not None:
                    grad_dx, grad_dy = grad

        if vert and nv > 0 and inferred_lvf in (1, 3) and vert + nv * 8 <= len(mv):
            uv_off = vert + nv * 4
            uvs = struct.unpack_from(f"<{nv * 2}H", mv, uv_off)
            u_vals: list[int] = []
            v_vals: list[int] = []
            for vx, vy in active_verts:
                idx = vy * (w + 1) + vx
                if 0 <= idx < nv:
                    u_vals.append(uvs[2 * idx])
                    v_vals.append(uvs[2 * idx + 1])
            if u_vals:
                uv_range_u = (min(u_vals), max(u_vals))
                uv_range_v = (min(v_vals), max(v_vals))

        results.append(
            Mh2oInstanceInfo(
                adt_x=adt_x,
                adt_y=adt_y,
                chunk_x=cx,
                chunk_y=cy,
                layer=layer,
                liquid_type=lt,
                liquid_object_or_lvf=lvf,
                min_height=minh,
                max_height=maxh,
                x_off=xo,
                y_off=yo,
                width=w,
                height=h,
                has_exists_bitmap=ex != 0,
                active_cells=len(active_tiles),
                has_vertex_data=vert != 0,
                vertex_bytes=vert_bytes,
                bytes_per_vertex=bpv,
                inferred_lvf=inferred_lvf,
                active_h_min=active_h_min,
                active_h_max=active_h_max,
                active_h_mean=active_h_mean,
                grad_dh_dx=grad_dx,
                grad_dh_dy=grad_dy,
                uv_range_u=uv_range_u,
                uv_range_v=uv_range_v,
            )
        )
    return results


def scan_map_mh2o(
    storage: CascStorage,
    listfile: Listfile,
    map_name: str,
) -> tuple[int, int, list[Mh2oInstanceInfo]]:
    """Scan all populated root ADTs of a map and parse their `MH2O` instances.

    Args:
        storage: Open CASC storage.
        listfile: Listfile filtered to `world/maps/<map_name>/`.
        map_name: Internal map name (`azeroth` or `kalimdor`).

    Returns:
        Tuple `(adt_total, adt_with_mh2o, instances)`.

    Raises:
        FileNotFoundError: If the map WDT is missing from the listfile.
    """
    wdt_path = f"world/maps/{map_name}/{map_name}.wdt"
    wdt_fdid = listfile.fdid_of(wdt_path)
    if wdt_fdid is None:
        raise FileNotFoundError(f"Missing WDT in listfile: {wdt_path}")
    records = parse_maid(storage.read_fdid(wdt_fdid))
    root_names = listfile.paths_of(rec.root_adt for rec in records if rec is not None and rec.root_adt)
    adt_re = re.compile(rf"^world/maps/{re.escape(map_name)}/{re.escape(map_name)}_(\d+)_(\d+)\.adt$")

    adt_total = 0
    adt_with_mh2o = 0
    all_instances: list[Mh2oInstanceInfo] = []

    for idx, rec in enumerate(records):
        if rec is None or rec.root_adt == 0:
            continue
        match = adt_re.match(root_names.get(rec.root_adt, ""))
        if match is not None:
            ax, ay = int(match.group(1)), int(match.group(2))
        else:
            ax, ay = idx % 64, idx // 64
        _ = maid_index(ax, ay)
        adt_total += 1
        try:
            adt_bytes = storage.read_fdid(rec.root_adt)
        except Exception:
            continue
        mh2o = next((payload for cid, payload in iter_chunks(adt_bytes) if cid == "MH2O"), None)
        if mh2o is None:
            continue
        adt_with_mh2o += 1
        all_instances.extend(parse_mh2o_instances(mh2o, ax, ay))

    return adt_total, adt_with_mh2o, all_instances


def _format_compass_dir(dx: float, dy: float) -> str:
    """Convert a downhill vector `(dx, dy)` (`+x` East, `+y` South) to compass label.

    Args:
        dx: Eastward component.
        dy: Southward component.

    Returns:
        8-wind compass direction string.
    """
    angle = math.degrees(math.atan2(dy, dx))
    dirs = ["E", "SE", "S", "SW", "W", "NW", "N", "NE"]
    idx = int((angle + 22.5) // 45.0) % 8
    return dirs[idx]


def summarize_liquid_db2(lt_map: dict[int, LiquidTypeFull], lo_map: dict[int, LiquidObjectRow]) -> None:
    """Print `LiquidType.db2` and `LiquidObject.db2` comparisons for River/Lake/Ocean.

    Args:
        lt_map: Parsed `LiquidType.db2` map.
        lo_map: Parsed `LiquidObject.db2` map.
    """
    print("=== 1. LiquidType.db2: River (1288) vs Lake (1240, 1324, 1325) vs Ocean (1250) vs Classic (5) ===")
    focus = [5, 1240, 1250, 1288, 1319, 1320, 1324, 1325, 1337, 1343, 1344, 1350]
    for lid in focus:
        r = lt_map.get(lid)
        if r is None:
            continue
        print(
            f"  ID {lid:4d} | {r.name:<42} | flags={r.flags:#06x} | bank={r.sound_bank} | "
            f"mat={r.material_id:>3} | pm={r.particle_movement} | col20={[round(x, 4) for x in r.floats4_col20]}"
        )
    r1240, r1288, r1250 = lt_map[1240], lt_map[1288], lt_map[1250]
    print("\n  Diffs in Float[0..37] between 1240 (Lake), 1288 (River), 1250 (Ocean):")
    for i in range(38):
        a, b, c = r1240.floats38[i], r1288.floats38[i], r1250.floats38[i]
        if len({round(a, 6), round(b, 6), round(c, 6)}) > 1:
            print(f"    Float[{i:2d}]: 1240(Lake)={a:.6g}  1288(River)={b:.6g}  1250(Ocean)={c:.6g}")

    print(f"\n=== 2. LiquidObject.db2 summary ({len(lo_map)} records, min={min(lo_map)}, max={max(lo_map)}) ===")
    nonzero_flow = [o for o in lo_map.values() if o.flow_direction != 0.0 or o.flow_speed != 0.0]
    print(f"  Records with non-zero FlowDirection or FlowSpeed: {len(nonzero_flow)}")
    for o in nonzero_flow[:15]:
        lt_name = lt_map[o.liquid_type_id].name if o.liquid_type_id in lt_map else "?"
        print(
            f"    LO {o.object_id:5d}: dir={o.flow_direction:7.2f} speed={o.flow_speed:5.2f} "
            f"lt={o.liquid_type_id} ({lt_name}) fish={int(o.fishable)}"
        )


def summarize_map_scan(
    map_name: str,
    adt_total: int,
    adt_with_mh2o: int,
    instances: list[Mh2oInstanceInfo],
    lt_map: dict[int, LiquidTypeFull],
    lo_map: dict[int, LiquidObjectRow],
) -> None:
    """Print full-map statistics of `MH2O` liquid types, LVF, slopes, and UV presence.

    Args:
        map_name: Internal map name.
        adt_total: Total populated root ADTs in WDT.
        adt_with_mh2o: ADTs that contain an `MH2O` chunk.
        instances: All parsed `SMLiquidInstance` records.
        lt_map: Parsed `LiquidType.db2` map.
        lo_map: Parsed `LiquidObject.db2` map.
    """
    print(f"\n=== MAP {map_name.upper()}: {adt_total} ADTs, {adt_with_mh2o} with MH2O, {len(instances)} instances ===")
    by_lt: dict[int, list[Mh2oInstanceInfo]] = defaultdict(list)
    for inst in instances:
        by_lt[inst.liquid_type].append(inst)

    print(
        f"  {'LT':>5} | {'Name':<40} | {'Insts':>6} | {'ADTs':>4} | {'Cells':>8} | "
        f"{'LVF/LO values (top 3)':<28} | {'BPV':<10} | {'Sloped(>0.01)':>13}"
    )
    print("  " + "-" * 138)
    for lt_id, items in sorted(by_lt.items(), key=lambda kv: -len(kv[1])):
        name = lt_map[lt_id].name if lt_id in lt_map else "<UNKNOWN>"
        adt_set = {(x.adt_x, x.adt_y) for x in items}
        cells = sum(x.active_cells for x in items)
        lvf_counts = Counter(x.liquid_object_or_lvf for x in items)
        lvf_str = ", ".join(f"{k}:{v}" for k, v in lvf_counts.most_common(3))
        bpv_counts = Counter(round(x.bytes_per_vertex, 2) for x in items)
        bpv_str = ",".join(f"{k:g}:{v}" for k, v in bpv_counts.most_common(3))
        sloped = sum(1 for x in items if (x.max_height - x.min_height) > 0.01)
        print(
            f"  {lt_id:>5} | {name:<40} | {len(items):>6} | {len(adt_set):>4} | {cells:>8} | "
            f"{lvf_str:<28} | {bpv_str:<10} | {sloped:>6} ({100*sloped/len(items):4.1f}%)"
        )

    # Check how many liquid_object_or_lvf >= 42 exist in LiquidObject.db2
    all_lo_ids = {x.liquid_object_or_lvf for x in instances if x.liquid_object_or_lvf >= 42}
    in_db2 = sorted(oid for oid in all_lo_ids if oid in lo_map)
    missing_db2 = sorted(oid for oid in all_lo_ids if oid not in lo_map)
    print(f"  Distinct LO IDs >= 42 used in MH2O: {len(all_lo_ids)} (in LiquidObject.db2: {len(in_db2)}, missing: {len(missing_db2)})")
    if in_db2:
        print(f"    Sample present in LiquidObject.db2: {in_db2[:10]}")
    if missing_db2:
        print(f"    Sample missing from LiquidObject.db2: {missing_db2[:15]}")

    # Check any LVF 1 or 3 (UVMap present) across the entire map
    uv_insts = [x for x in instances if x.inferred_lvf in (1, 3)]
    print(f"  Instances with UVMap (inferred LVF 1 or 3 / BPV 8 or 9): {len(uv_insts)}")
    if uv_insts:
        uv_by_lt = Counter(x.liquid_type for x in uv_insts)
        print(f"    By liquid_type: {dict(uv_by_lt)}")
        for sample in uv_insts[:5]:
            print(
                f"    Sample UV: adt=({sample.adt_x},{sample.adt_y}) chunk=({sample.chunk_x},{sample.chunk_y}) "
                f"lt={sample.liquid_type} lvf={sample.liquid_object_or_lvf} bpv={sample.bytes_per_vertex:g} "
                f"u={sample.uv_range_u} v={sample.uv_range_v}"
            )


def inspect_region_adts(
    label: str,
    map_name: str,
    coords: Iterable[tuple[int, int]],
    instances: list[Mh2oInstanceInfo],
    lt_map: dict[int, LiquidTypeFull],
) -> None:
    """Print detailed fluid and slope diagnostics for specific ADTs.

    Args:
        label: Human-readable region title.
        map_name: Map internal name.
        coords: ADT `(x, y)` coordinates to inspect.
        instances: All `MH2O` instances parsed for the map.
        lt_map: Parsed `LiquidType.db2` map.
    """
    coord_set = set(coords)
    by_adt: dict[tuple[int, int], list[Mh2oInstanceInfo]] = defaultdict(list)
    for inst in instances:
        if (inst.adt_x, inst.adt_y) in coord_set:
            by_adt[(inst.adt_x, inst.adt_y)].append(inst)

    print(f"\n--- Region: {label} ({map_name}) ---")
    for ax, ay in coords:
        items = by_adt.get((ax, ay), [])
        if not items:
            print(f"  {map_name}_{ax}_{ay}: <no MH2O instances>")
            continue
        lt_counts = Counter(x.liquid_type for x in items)
        summary = ", ".join(
            f"{lt}({lt_map[lt].name if lt in lt_map else '?'}):{cnt}" for lt, cnt in lt_counts.most_common()
        )
        sloped_items = [x for x in items if (x.max_height - x.min_height) > 0.01]
        h_mins = [x.active_h_min for x in items if x.active_h_min is not None]
        h_maxs = [x.active_h_max for x in items if x.active_h_max is not None]
        h_span = f"[{min(h_mins):.2f}..{max(h_maxs):.2f}]" if h_mins else "n/a"
        print(
            f"  {map_name}_{ax}_{ay}: {len(items)} insts, {sum(x.active_cells for x in items)} cells, "
            f"sloped={len(sloped_items)}, h={h_span} | {summary}"
        )
        # Show up to 3 steepest chunks with downhill compass direction
        steep = sorted(
            [x for x in items if x.grad_dh_dx is not None and x.grad_dh_dy is not None],
            key=lambda x: -(x.max_height - x.min_height),
        )
        for s in steep[:3]:
            assert s.grad_dh_dx is not None and s.grad_dh_dy is not None
            mag = math.hypot(s.grad_dh_dx, s.grad_dh_dy)
            if mag < 1e-4:
                continue
            down_dir = _format_compass_dir(-s.grad_dh_dx, -s.grad_dh_dy)
            print(
                f"    chunk({s.chunk_x:2d},{s.chunk_y:2d}) lt={s.liquid_type} lo={s.liquid_object_or_lvf} "
                f"bpv={s.bytes_per_vertex:g} hdr=[{s.min_height:.2f},{s.max_height:.2f}] "
                f"grad=({s.grad_dh_dx:+.3f},{s.grad_dh_dy:+.3f})/tile -> downhill {down_dir}"
            )


def analyze_river_1288(map_name: str, instances: list[Mh2oInstanceInfo]) -> None:
    """Summarize height slopes, gradients, and neighbor continuity for `1288` (River).

    Args:
        map_name: Map internal name.
        instances: All `MH2O` instances parsed for the map.
    """
    rivers = [x for x in instances if x.liquid_type == 1288]
    print(f"\n=== 1288 (PBRWater - Generic - River) deep dive on {map_name}: {len(rivers)} instances ===")
    if not rivers:
        return
    deltas = [x.max_height - x.min_height for x in rivers]
    flat = sum(1 for d in deltas if d <= 0.01)
    gentle = sum(1 for d in deltas if 0.01 < d <= 0.5)
    moderate = sum(1 for d in deltas if 0.5 < d <= 2.0)
    steep = sum(1 for d in deltas if d > 2.0)
    with_grad = [
        x for x in rivers if x.grad_dh_dx is not None and x.grad_dh_dy is not None and math.hypot(x.grad_dh_dx, x.grad_dh_dy) > 0.005
    ]
    print(f"  Header slope (max_h - min_h): flat(<=0.01)={flat}, gentle(0.01..0.5]={gentle}, mod(0.5..2]={moderate}, steep(>2)={steep}")
    print(f"  Instances with vertex height_map gradient > 0.005 y/tile: {len(with_grad)} / {len(rivers)}")
    adt_counts = Counter((x.adt_x, x.adt_y) for x in rivers)
    print(f"  Top ADTs with 1288: {adt_counts.most_common(12)}")


def main() -> None:
    """CLI entry point for the MH2O and river flow probe."""
    parser = argparse.ArgumentParser(description="Probe MH2O instances, LiquidObject.db2, and river flow.")
    parser.add_argument("wow_root", type=Path, help="Path to WoW install root")
    parser.add_argument("--product", default="wowf", help="Product code (default: wowf)")
    parser.add_argument("--listfile", type=Path, default=DEFAULT_LISTFILE_PATH, help="Path to community-listfile.csv")
    args = parser.parse_args()

    lf = Listfile.load(
        args.listfile,
        path_filter=lambda p: (
            p.startswith("world/maps/azeroth/")
            or p.startswith("world/maps/kalimdor/")
            or p in ("dbfilesclient/liquidtype.db2", "dbfilesclient/liquidobject.db2")
        ),
    )

    with CascStorage(args.wow_root, args.product) as storage:
        print(f"Build: {storage.build} | Product: {args.product}")
        lt_fdid = lf.fdid_of("dbfilesclient/liquidtype.db2") or STANDARD_LIQUID_TYPE_FDID
        lo_fdid = lf.fdid_of("dbfilesclient/liquidobject.db2") or STANDARD_LIQUID_OBJECT_FDID
        lt_map = parse_liquid_type_full(storage.read_fdid(lt_fdid))
        lo_map = parse_liquid_object_db2(storage.read_fdid(lo_fdid))
        summarize_liquid_db2(lt_map, lo_map)

        az_total, az_mh2o, az_insts = scan_map_mh2o(storage, lf, "azeroth")
        summarize_map_scan("azeroth", az_total, az_mh2o, az_insts, lt_map, lo_map)
        analyze_river_1288("azeroth", az_insts)

        kal_total, kal_mh2o, kal_insts = scan_map_mh2o(storage, lf, "kalimdor")
        summarize_map_scan("kalimdor", kal_total, kal_mh2o, kal_insts, lt_map, lo_map)
        analyze_river_1288("kalimdor", kal_insts)

        inspect_region_adts(
            "Río Elwynn / Westfall / Duskwood",
            "azeroth",
            [(30, 49), (31, 49), (32, 49), (31, 50), (32, 50), (30, 50)],
            az_insts,
            lt_map,
        )
        inspect_region_adts(
            "Lago de Elwynn (Crystal/Stonecairn) y Loch Modan",
            "azeroth",
            [(33, 49), (34, 49), (33, 50), (37, 43), (38, 43), (38, 44)],
            az_insts,
            lt_map,
        )
        inspect_region_adts(
            "Playas / Océano Azeroth (Westfall, Stranglethorn, Wetlands)",
            "azeroth",
            [(28, 50), (29, 50), (30, 53), (31, 41)],
            az_insts,
            lt_map,
        )
        inspect_region_adts(
            "Río Southfury (Durotar / Barrens)",
            "kalimdor",
            [(36, 32), (36, 33), (36, 34), (37, 32), (37, 33), (37, 34), (38, 32), (38, 33), (38, 34)],
            kal_insts,
            lt_map,
        )
        inspect_region_adts(
            "Playas / Océano Kalimdor (Durotar, Barrens, Tanaris)",
            "kalimdor",
            [(39, 33), (40, 34), (38, 37), (38, 44)],
            kal_insts,
            lt_map,
        )


if __name__ == "__main__":
    main()
