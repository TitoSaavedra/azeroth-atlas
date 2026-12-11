"""Read-only probe of ADT terrain facts for the navmesh baker: MCNK flags and holes, MH2O liquids, MODF and MDDF.

It samples tiles (seeded, in clusters of adjacent tiles, spread over several maps) from the client's own map index
files (the WDT `MAID` records) and reads each root ADT and `_obj0` ADT with raw struct reads. The importer's
convenience parsers are not used for the measured fields because they hide them (they turn a zero scale into 1.0,
index the liquid bitmap by chunk, and raise on odd rectangles).

Output is numbers only: counts, flag values, ids, scale values and byte lengths.

Run it through the importer container (see findings.md). Example, inside the container:
    python /probe/scripts/probe_terrain.py /wow --out /probe/out/terrain.json
"""

from __future__ import annotations

import bisect
import struct
import sys
from collections import Counter, defaultdict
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
    MODF_FLAG_HAS_SCALE,
    Deadline,
    TileRef,
    build_parser,
    chunks_lenient,
    eprint,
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

DEFAULT_LIMIT = 40
MCNK_FLAG_IMPASS = 0x2
MCNK_FLAG_HIRES_HOLES = 0x10000
MCNK_HEADER_SIZE = 0x80
MH2O_CHUNK_COUNT = 256
MH2O_HEADER_ENTRY = struct.Struct("<3I")
MH2O_INSTANCE = struct.Struct("<HHffBBBBII")
MH2O_ATTRIBUTES_SIZE = 16
MH2O_HEADER_BYTES = MH2O_CHUNK_COUNT * MH2O_HEADER_ENTRY.size
FULL_RECT_SIDE = 8


def analyze_mcnk(payload: bytes | memoryview) -> tuple[int, int, bytes] | None:
    """Read the header fields of one MCNK that the baker needs.

    Args:
        payload: MCNK chunk payload.

    Returns:
        `(flags, holes_low_res, holes_high_res_bytes)` or None when the payload is shorter than the 0x80 header.
    """
    if len(payload) < MCNK_HEADER_SIZE:
        return None
    flags = struct.unpack_from("<I", payload, 0x00)[0]
    holes_low = struct.unpack_from("<H", payload, 0x3C)[0]
    holes_high = bytes(payload[0x14:0x1C])
    return flags, holes_low, holes_high


def rect_masks(x: int, y: int, width: int, height: int) -> tuple[int, int]:
    """Build the two candidate bit masks of an instance rectangle.

    Args:
        x: First tile column of the rectangle in the 8 x 8 chunk.
        y: First tile row.
        width: Rectangle width in tiles.
        height: Rectangle height in tiles.

    Returns:
        `(absolute_mask, relative_mask)`. The absolute mask has bit `(y + row) * 8 + (x + col)` for each rectangle
        cell. The relative mask has bits `0 .. width * height - 1`.
    """
    absolute = 0
    for row in range(height):
        for col in range(width):
            absolute |= 1 << ((y + row) * FULL_RECT_SIDE + x + col)
    relative = (1 << (width * height)) - 1
    return absolute, relative


def classify_mask(mask: int, absolute: int, relative: int) -> str:
    """Say which bitmap indexing rule a measured bitmap value is consistent with.

    Args:
        mask: Bitmap bytes as a little-endian integer.
        absolute: Chunk-absolute candidate mask of the rectangle.
        relative: Rectangle-relative candidate mask.

    Returns:
        One of `zero_mask`, `all_ones_both`, `all_ones_abs_only`, `all_ones_rel_only`, `subset_both`,
        `subset_abs_only`, `subset_rel_only`, `subset_neither`.
    """
    if mask == 0:
        return "zero_mask"
    if mask == absolute and mask == relative:
        return "all_ones_both"
    if mask == absolute:
        return "all_ones_abs_only"
    if mask == relative:
        return "all_ones_rel_only"
    in_abs = mask & ~absolute == 0
    in_rel = mask & ~relative == 0
    if in_abs and in_rel:
        return "subset_both"
    if in_abs:
        return "subset_abs_only"
    if in_rel:
        return "subset_rel_only"
    return "subset_neither"


def scan_mh2o(payload: bytes | memoryview) -> dict[str, Any]:
    """Scan an MH2O payload and measure the exists bitmap length of every instance.

    The measured length is the distance from the bitmap offset to the next known block start: any instance array, any
    16-byte attribute block, any other bitmap, any vertex block, or the end of the payload. It is an upper bound on the
    real bitmap length, exact when the bitmap is followed directly by the next block.

    Args:
        payload: MH2O chunk payload (the bytes after the chunk header).

    Returns:
        `{"chunks": [(layer_count, offset_attributes), ...], "instances": [dict, ...], "errors": {name: count}}`.
        Each instance dict has `chunk`, `liquid_type`, `lvf`, `x`, `y`, `w`, `h`, `exists_at`, `vertices_at`, `gap`
        (None when there is no bitmap) and `head` (the first bytes of the bitmap, at most 8).
    """
    view = memoryview(payload)
    errors: Counter = Counter()
    if len(view) < MH2O_HEADER_BYTES:
        errors["short_header_table"] += 1
        return {"chunks": [], "instances": [], "errors": dict(errors)}
    starts: set[int] = {MH2O_HEADER_BYTES, len(view)}
    chunks: list[tuple[int, int]] = []
    raw_instances: list[tuple[int, tuple[Any, ...]]] = []
    for chunk in range(MH2O_CHUNK_COUNT):
        offset_instances, layer_count, offset_attributes = MH2O_HEADER_ENTRY.unpack_from(
            view, chunk * MH2O_HEADER_ENTRY.size
        )
        chunks.append((layer_count, offset_attributes))
        if offset_attributes:
            starts.add(offset_attributes)
            starts.add(offset_attributes + MH2O_ATTRIBUTES_SIZE)
        if layer_count == 0:
            continue
        starts.add(offset_instances)
        starts.add(offset_instances + layer_count * MH2O_INSTANCE.size)
        for layer in range(layer_count):
            at = offset_instances + layer * MH2O_INSTANCE.size
            if at + MH2O_INSTANCE.size > len(view):
                errors["instance_past_payload"] += 1
                break
            values = MH2O_INSTANCE.unpack_from(view, at)
            raw_instances.append((chunk, values))
            if values[8]:
                starts.add(values[8])
            if values[9]:
                starts.add(values[9])
    ordered = sorted(starts)
    instances: list[dict[str, Any]] = []
    for chunk, values in raw_instances:
        liquid_type, lvf, _min_h, _max_h, x, y, width, height, exists_at, vertices_at = values
        gap: int | None = None
        head = b""
        if exists_at:
            position = bisect.bisect_right(ordered, exists_at)
            next_start = ordered[position] if position < len(ordered) else len(view)
            gap = next_start - exists_at
            head = bytes(view[exists_at : exists_at + min(gap, 8)])
        instances.append(
            {
                "chunk": chunk,
                "liquid_type": liquid_type,
                "lvf": lvf,
                "x": x,
                "y": y,
                "w": width,
                "h": height,
                "exists_at": exists_at,
                "vertices_at": vertices_at,
                "gap": gap,
                "head": head,
            }
        )
    return {"chunks": chunks, "instances": instances, "errors": dict(errors)}


class TerrainStats:
    """Accumulates the terrain counters over the sampled tiles."""

    def __init__(self) -> None:
        """Create empty counters."""
        self.tiles: list[dict[str, Any]] = []
        self.chunk_id_hist: Counter = Counter()
        self.mcnk_total = 0
        self.mcnk_short = 0
        self.flag_bits: Counter = Counter()
        self.flag_values: Counter = Counter()
        self.impass_by_map: Counter = Counter()
        self.impass_tiles_by_map: Counter = Counter()
        self.mcnk_by_map: Counter = Counter()
        self.low_holes_chunks = 0
        self.high_holes_chunks = 0
        self.low_holes_nonzero_with_hires_flag = 0
        self.high_bytes_nonzero_without_hires_flag = 0
        self.impass_and_any_hole = 0
        self.mh2o_tiles = 0
        self.root_tiles = 0
        self.layers_per_chunk: Counter = Counter()
        self.attributes_zero_with_layers = 0
        self.instances = 0
        self.liquid_types: Counter = Counter()
        self.vertex_formats: Counter = Counter()
        self.liquid_objects: Counter = Counter()
        self.rect_sizes: Counter = Counter()
        self.vertices_at_zero = 0
        self.invalid_rects = 0
        self.mh2o_errors: Counter = Counter()
        self.partial_instances = 0
        self.partial_no_bitmap = 0
        self.partial_fit: Counter = Counter()
        self.partial_gaps: Counter = Counter()
        self.partial_mask: Counter = Counter()
        self.partial_lvf_ge_42 = 0
        self.full_instances = 0
        self.full_gaps: Counter = Counter()
        self.full_no_bitmap = 0
        self.modf_total = 0
        self.modf_flags: Counter = Counter()
        self.modf_scale_flag4: Counter = Counter()
        self.modf_scale_no_flag4: Counter = Counter()
        self.modf_doodad_set: Counter = Counter()
        self.modf_name_set: Counter = Counter()
        self.modf_ids: dict[int, set[tuple[int, int, int]]] = defaultdict(set)
        self.modf_same_tile_dups = 0
        self.mddf_total = 0
        self.mddf_flags: Counter = Counter()
        self.mddf_scale: Counter = Counter()
        self.mddf_ids: dict[int, set[tuple[int, int, int]]] = defaultdict(set)
        self.mddf_same_tile_dups = 0
        self.unclean_files = 0

    def add_root(self, tile: TileRef, data: bytes) -> None:
        """Count the MCNK headers and the MH2O liquids of one root ADT.

        Args:
            tile: The tile the file belongs to.
            data: Root ADT bytes.
        """
        chunks, is_clean = chunks_lenient(data)
        if not is_clean:
            self.unclean_files += 1
        self.root_tiles += 1
        impass_in_tile = 0
        for chunk_id, payload in chunks:
            self.chunk_id_hist[f"root:{chunk_id}"] += 1
            if chunk_id == "MCNK":
                impass_in_tile += self._add_mcnk(tile.map_id, payload)
            elif chunk_id == "MH2O":
                self.mh2o_tiles += 1
                self.add_mh2o(payload)
        if impass_in_tile:
            self.impass_tiles_by_map[tile.map_id] += 1

    def _add_mcnk(self, map_id: int, payload: memoryview) -> int:
        """Count one MCNK header.

        Args:
            map_id: Map the chunk belongs to.
            payload: MCNK payload.

        Returns:
            1 when the chunk has the impassable bit, else 0.
        """
        parsed = analyze_mcnk(payload)
        if parsed is None:
            self.mcnk_short += 1
            return 0
        flags, holes_low, holes_high = parsed
        self.mcnk_total += 1
        self.mcnk_by_map[map_id] += 1
        self.flag_values[flags] += 1
        for bit in range(32):
            if flags & (1 << bit):
                self.flag_bits[bit] += 1
        has_hires_flag = bool(flags & MCNK_FLAG_HIRES_HOLES)
        has_high_bytes = any(holes_high)
        if has_hires_flag and has_high_bytes:
            self.high_holes_chunks += 1
        if not has_hires_flag and holes_low:
            self.low_holes_chunks += 1
        if has_hires_flag and holes_low:
            self.low_holes_nonzero_with_hires_flag += 1
        if not has_hires_flag and has_high_bytes:
            self.high_bytes_nonzero_without_hires_flag += 1
        is_impassable = bool(flags & MCNK_FLAG_IMPASS)
        if is_impassable:
            self.impass_by_map[map_id] += 1
            if holes_low or (has_hires_flag and has_high_bytes):
                self.impass_and_any_hole += 1
        return 1 if is_impassable else 0

    def add_mh2o(self, payload: memoryview) -> None:
        """Count the liquid instances of one MH2O chunk.

        Args:
            payload: MH2O payload.
        """
        scan = scan_mh2o(payload)
        self.mh2o_errors.update(scan["errors"])
        for layer_count, offset_attributes in scan["chunks"]:
            self.layers_per_chunk[layer_count] += 1
            if layer_count > 0 and offset_attributes == 0:
                self.attributes_zero_with_layers += 1
        for instance in scan["instances"]:
            self._add_instance(instance)

    def _add_instance(self, instance: dict[str, Any]) -> None:
        """Count one liquid instance.

        Args:
            instance: One entry of `scan_mh2o(...)["instances"]`.
        """
        self.instances += 1
        self.liquid_types[instance["liquid_type"]] += 1
        lvf = instance["lvf"]
        if lvf >= 42:
            self.liquid_objects[lvf] += 1
        else:
            self.vertex_formats[lvf] += 1
        if instance["vertices_at"] == 0:
            self.vertices_at_zero += 1
        x, y, width, height = instance["x"], instance["y"], instance["w"], instance["h"]
        self.rect_sizes[(width, height)] += 1
        is_valid = width > 0 and height > 0 and x + width <= FULL_RECT_SIDE and y + height <= FULL_RECT_SIDE
        if not is_valid:
            self.invalid_rects += 1
            return
        gap = instance["gap"]
        is_full = width == FULL_RECT_SIDE and height == FULL_RECT_SIDE
        if is_full:
            self.full_instances += 1
            if gap is None:
                self.full_no_bitmap += 1
            else:
                self.full_gaps[gap] += 1
            return
        self.partial_instances += 1
        if lvf >= 42:
            self.partial_lvf_ge_42 += 1
        if gap is None:
            self.partial_no_bitmap += 1
            return
        rect_bytes = (width * height + 7) // 8
        fits_rect = gap == rect_bytes
        fits_chunk = gap == FULL_RECT_SIDE
        if fits_rect and fits_chunk:
            fit = "both"
        elif fits_rect:
            fit = "rect_only"
        elif fits_chunk:
            fit = "chunk_only"
        else:
            fit = "neither"
        self.partial_fit[fit] += 1
        self.partial_gaps[(width, height, gap)] += 1
        mask = int.from_bytes(instance["head"], "little")
        absolute, relative = rect_masks(x, y, width, height)
        self.partial_mask[classify_mask(mask, absolute, relative)] += 1

    def add_obj0(self, tile: TileRef, data: bytes) -> None:
        """Count the placements of one `_obj0` ADT.

        Args:
            tile: The tile the file belongs to.
            data: `_obj0` ADT bytes.
        """
        modf, mddf, chunk_ids, is_clean = read_obj0_placements(data)
        if not is_clean:
            self.unclean_files += 1
        for chunk_id in chunk_ids:
            self.chunk_id_hist[f"obj0:{chunk_id}"] += 1
        key = (tile.map_id, tile.x, tile.y)
        seen_modf: set[int] = set()
        for _name_id, unique_id, flags, doodad_set, name_set, raw_scale in modf:
            self.modf_total += 1
            self.modf_flags[flags] += 1
            if flags & MODF_FLAG_HAS_SCALE:
                self.modf_scale_flag4[raw_scale] += 1
            else:
                self.modf_scale_no_flag4[raw_scale] += 1
            self.modf_doodad_set[doodad_set] += 1
            self.modf_name_set[name_set] += 1
            if unique_id in seen_modf:
                self.modf_same_tile_dups += 1
            seen_modf.add(unique_id)
            self.modf_ids[unique_id].add(key)
        seen_mddf: set[int] = set()
        for _name_id, unique_id, raw_scale, flags in mddf:
            self.mddf_total += 1
            self.mddf_flags[flags] += 1
            self.mddf_scale[raw_scale] += 1
            if unique_id in seen_mddf:
                self.mddf_same_tile_dups += 1
            seen_mddf.add(unique_id)
            self.mddf_ids[unique_id].add(key)

    def to_json(self) -> dict[str, Any]:
        """Build the JSON-serializable counters.

        Returns:
            The result sections: `mcnk`, `mh2o`, `modf`, `mddf`, `chunks`.
        """
        gap_rows = sorted(
            ([w, h, gap, count] for (w, h, gap), count in self.partial_gaps.items()),
            key=lambda row: (-row[3], row[0], row[1], row[2]),
        )
        mcnk = {
            "chunks_read": self.mcnk_total,
            "chunks_too_short": self.mcnk_short,
            "root_files": self.root_tiles,
            "flag_bit_counts": histogram(self.flag_bits),
            "flag_value_counts": histogram(self.flag_values, as_hex=True, cap=40),
            "impassable_bit_0x2": sum(self.impass_by_map.values()),
            "impassable_by_map": histogram(self.impass_by_map),
            "impassable_tiles_by_map": histogram(self.impass_tiles_by_map),
            "chunks_by_map": histogram(self.mcnk_by_map),
            "high_res_holes_flag_0x10000": self.flag_bits.get(16, 0),
            "chunks_with_low_res_holes": self.low_holes_chunks,
            "chunks_with_high_res_holes": self.high_holes_chunks,
            "low_res_holes_nonzero_when_high_res_flag_set": self.low_holes_nonzero_with_hires_flag,
            "high_res_bytes_nonzero_when_high_res_flag_clear": self.high_bytes_nonzero_without_hires_flag,
            "impassable_chunks_with_any_hole": self.impass_and_any_hole,
        }
        mh2o = {
            "files_with_mh2o": self.mh2o_tiles,
            "errors": histogram(self.mh2o_errors),
            "layers_per_chunk": histogram(self.layers_per_chunk),
            "layered_chunks_with_zero_attribute_offset": self.attributes_zero_with_layers,
            "instances": self.instances,
            "liquid_type_counts": histogram(self.liquid_types, cap=80),
            "vertex_format_counts_le_41": histogram(self.vertex_formats),
            "liquid_object_value_counts_ge_42": histogram(self.liquid_objects, cap=60),
            "rect_size_counts": histogram(self.rect_sizes, cap=40),
            "instances_without_vertex_data": self.vertices_at_zero,
            "instances_with_invalid_rect": self.invalid_rects,
            "full_8x8_instances": self.full_instances,
            "full_8x8_without_bitmap": self.full_no_bitmap,
            "full_8x8_measured_bitmap_bytes": histogram(self.full_gaps),
            "partial_instances": self.partial_instances,
            "partial_instances_lvf_ge_42": self.partial_lvf_ge_42,
            "partial_without_bitmap": self.partial_no_bitmap,
            "partial_fit_counts": histogram(self.partial_fit),
            "partial_measured_bytes_rows_w_h_bytes_count": gap_rows[:60],
            "partial_bitmap_value_evidence": histogram(self.partial_mask),
            "rule_rect_relative_bytes": "ceil(width * height / 8)",
            "rule_chunk_bytes": 8,
        }
        modf = {
            "records": self.modf_total,
            "flag_counts": histogram(self.modf_flags, as_hex=True),
            "scale_raw_when_flag_0x4_set": histogram(self.modf_scale_flag4, cap=60),
            "scale_raw_when_flag_0x4_clear": histogram(self.modf_scale_no_flag4, cap=60),
            "doodad_set_counts": histogram(self.modf_doodad_set, cap=40),
            "name_set_counts": histogram(self.modf_name_set, cap=40),
            "unique_ids": len(self.modf_ids),
            "unique_ids_in_more_than_one_tile": sum(1 for tiles in self.modf_ids.values() if len(tiles) > 1),
            "same_tile_duplicate_records": self.modf_same_tile_dups,
        }
        scale_values = list(self.mddf_scale)
        mddf = {
            "records": self.mddf_total,
            "flag_counts": histogram(self.mddf_flags, as_hex=True),
            "scale_min": min(scale_values) if scale_values else None,
            "scale_max": max(scale_values) if scale_values else None,
            "scale_zero_records": self.mddf_scale.get(0, 0),
            "scale_1024_records": self.mddf_scale.get(1024, 0),
            "scale_distinct": len(scale_values),
            "scale_counts": histogram(self.mddf_scale, cap=40),
            "unique_ids": len(self.mddf_ids),
            "unique_ids_in_more_than_one_tile": sum(1 for tiles in self.mddf_ids.values() if len(tiles) > 1),
            "same_tile_duplicate_records": self.mddf_same_tile_dups,
        }
        return {
            "mcnk": mcnk,
            "mh2o": mh2o,
            "modf": modf,
            "mddf": mddf,
            "chunks": histogram(self.chunk_id_hist),
            "files_with_truncated_chunks": self.unclean_files,
        }


def run(storage: Any, limit: int, seed: int, wdt_fdids: dict[int, int], deadline: Deadline) -> dict[str, Any] | None:
    """Sample tiles and measure them.

    Args:
        storage: Open `CascStorage`.
        limit: Number of tiles to sample.
        seed: Random seed.
        wdt_fdids: Map id to WDT FileDataID.
        deadline: Time budget.

    Returns:
        The result document, or None when no tile could be sampled.
    """
    failures: Counter = Counter()
    tile_index = load_tile_index(storage, wdt_fdids, failures, deadline)
    tiles, adjacent_pairs = sample_tiles(tile_index, limit, seed)
    if not tiles:
        return None
    root_by_fdid = {tile.root_adt: tile for tile in tiles}
    obj0_by_fdid = {tile.obj0_adt: tile for tile in tiles if tile.obj0_adt}
    fdids = list(dict.fromkeys([*root_by_fdid, *obj0_by_fdid]))
    stats = TerrainStats()
    tiles_read = 0
    for fdid, data in read_batch(storage, fdids, failures, deadline):
        if data is None:
            continue
        if fdid in root_by_fdid:
            stats.add_root(root_by_fdid[fdid], data)
            tiles_read += 1
        if fdid in obj0_by_fdid:
            stats.add_obj0(obj0_by_fdid[fdid], data)
    per_map = Counter(tile.map_id for tile in tiles)
    document = {
        "probe": "terrain",
        "build": storage.build,
        "seed": seed,
        "limit": limit,
        "maps_available": sorted(tile_index),
        "maps_sampled": len(per_map),
        "tiles_per_map": histogram(per_map),
        "tiles_sampled": len(tiles),
        "adjacent_tile_pairs": adjacent_pairs,
        "root_files_read": tiles_read,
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
    parser = build_parser("Probe ADT terrain facts (MCNK, MH2O, MODF, MDDF) on a seeded tile sample.", DEFAULT_LIMIT)
    parser.add_argument(
        "--wdt",
        action="append",
        default=[],
        metavar="MAP=FDID",
        help="add or replace a map's WDT FileDataID (repeatable)",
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
            document = run(storage, args.limit, args.seed, wdt_fdids, deadline)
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
        f"build {document['build']}: {document['tiles_sampled']} tiles over {document['maps_sampled']} maps, "
        f"{document['mcnk']['chunks_read']} MCNK, {document['mh2o']['instances']} liquid instances, "
        f"{document['modf']['records']} MODF, {document['mddf']['records']} MDDF"
    )
    if document["maps_sampled"] < 4:
        eprint("warning: fewer than 4 maps were sampled")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
