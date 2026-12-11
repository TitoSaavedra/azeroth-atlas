"""Self-test of the m2 format probes on synthetic byte buffers. It never reads a real client file.

Run:
    python -I selftest.py

Every test builds tiny buffers in code, feeds them to the probes' parsing helpers (and to each probe's `run` through a
fake in-memory storage), and checks the numbers. Exit code 0 when all tests pass, 1 otherwise.
"""

from __future__ import annotations

import json
import struct
import sys
import traceback
from collections import Counter
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parents[3]
sys.path.insert(0, str(SCRIPTS))
sys.path.insert(0, str(ROOT / "importer" / "src"))

import probe_common  # noqa: E402
import probe_models  # noqa: E402
import probe_tables  # noqa: E402
import probe_terrain  # noqa: E402
import summarize  # noqa: E402
from wowread.errors import MissingFileError  # noqa: E402

CHECKS = 0


def check(condition: bool, message: str) -> None:
    """Count one assertion and fail loudly when it does not hold.

    Args:
        condition: The thing that must be true.
        message: Text shown on failure.

    Raises:
        AssertionError: If `condition` is false.
    """
    global CHECKS
    CHECKS += 1
    if not condition:
        raise AssertionError(message)


def wchunk(chunk_id: str, payload: bytes) -> bytes:
    """Build a reversed-id chunk (ADT, WDT, WMO style).

    Args:
        chunk_id: Four-character id, written reversed.
        payload: Chunk payload.

    Returns:
        Header plus payload.
    """
    return chunk_id[::-1].encode("ascii") + struct.pack("<I", len(payload)) + payload


def fchunk(chunk_id: str, payload: bytes) -> bytes:
    """Build a forward-id chunk (modern M2 style).

    Args:
        chunk_id: Four-character id.
        payload: Chunk payload.

    Returns:
        Header plus payload.
    """
    return chunk_id.encode("ascii") + struct.pack("<I", len(payload)) + payload


def blte(blocks: list[tuple[str, bytes]]) -> bytes:
    """Build a BLTE stream from `(mode, payload)` blocks.

    Args:
        blocks: Mode character (`N` plain, `E` encrypted) and payload per block.

    Returns:
        The BLTE bytes.
    """
    table = b""
    body = b""
    for mode, payload in blocks:
        raw = mode.encode("ascii") + payload
        table += struct.pack(">II", len(raw), len(payload)) + b"\x00" * 16
        body += raw
    header_size = 12 + 24 * len(blocks)
    prefix = b"BLTE" + struct.pack(">I", header_size) + bytes([0x0F]) + len(blocks).to_bytes(3, "big")
    return prefix + table + body


def build_wdc5(
    columns: list[tuple[int, int, int, int, int]],
    records: list[bytes],
    ids: list[int],
    *,
    record_size: int,
    layout_hash: int,
    pallet: bytes = b"",
    common: bytes = b"",
    encrypted_records: int = 0,
    id_list: bool = True,
) -> bytes:
    """Build a synthetic WDC5 table: one clear section and optionally one encrypted section.

    Args:
        columns: One `(offset_bits, size_bits, additional_size, storage_type, first_value)` per column.
        records: Record bytes of the clear section.
        ids: Record ids of the clear section.
        record_size: Bytes per record.
        layout_hash: Layout hash to write.
        pallet: Pallet block bytes.
        common: Common block bytes.
        encrypted_records: Number of records of a second, encrypted section (zero bytes).
        id_list: Write an id list per section.

    Returns:
        The table bytes.
    """
    section_count = 2 if encrypted_records else 1
    fsi = b"".join(struct.pack("<HH5I", off, size, add, kind, first, 0, 0) for off, size, add, kind, first in columns)
    field_meta = b"\x00" * (4 * len(columns))
    header_end = 136 + 68 + 40 * section_count + len(field_meta) + len(fsi) + len(pallet) + len(common)
    strings = b"\x00\x00\x00\x00"
    clear_block = b"".join(records) + strings + (b"".join(struct.pack("<I", i) for i in ids) if id_list else b"")
    clear_offset = header_end
    enc_offset = clear_offset + len(clear_block)
    enc_block = b"\x00" * (encrypted_records * record_size)
    sections = struct.pack(
        "<Q8I", 0, clear_offset, len(records), len(strings), 0, 4 * len(ids) if id_list else 0, 0, 0, 0
    )
    if encrypted_records:
        sections += struct.pack("<Q8I", 0x1122334455667788, enc_offset, encrypted_records, 0, 0, 0, 0, 0, 0)
    total_records = len(records) + encrypted_records
    fixed = struct.pack(
        "<9I2H7I",
        total_records,
        len(columns),
        record_size,
        len(strings),
        0x6613BED3,
        layout_hash,
        1,
        max(ids),
        0,
        0x4,
        0,
        len(columns),
        0,
        0,
        len(fsi),
        len(common),
        len(pallet),
        section_count,
    )
    head = b"WDC5" + struct.pack("<I", 5) + b"\x00" * 128 + fixed
    return head + sections + field_meta + fsi + pallet + common + clear_block + enc_block


class FakeIndex:
    """In-memory stand-in for `LocalIndex`."""

    def __init__(self, files: dict[int, bytes]) -> None:
        """Remember the files.

        Args:
            files: FileDataID to raw BLTE bytes.
        """
        self.files = files

    def find(self, ekey: bytes) -> int | None:
        """Look up an encoding key.

        Args:
            ekey: Key made by `FakeStorage.ekey`.

        Returns:
            The FileDataID used as the location, or None.
        """
        fdid = int.from_bytes(ekey, "big")
        return fdid if fdid in self.files else None


class FakeArchives:
    """In-memory stand-in for `ArchiveReader`."""

    def __init__(self, files: dict[int, bytes]) -> None:
        """Remember the files.

        Args:
            files: FileDataID to raw BLTE bytes.
        """
        self.files = files

    def read(self, location: int) -> bytes:
        """Return the raw BLTE of a location.

        Args:
            location: FileDataID.

        Returns:
            Raw BLTE bytes.
        """
        return self.files[location]


class FakeStorage:
    """In-memory stand-in for `CascStorage` that serves BLTE-wrapped synthetic files."""

    build = "0.0.0.0"

    def __init__(self, plain: dict[int, bytes], raw: dict[int, bytes] | None = None) -> None:
        """Wrap each plain file in a single N block.

        Args:
            plain: FileDataID to file bytes.
            raw: FileDataID to ready-made BLTE bytes (overrides `plain`).
        """
        self.plain = plain
        self.blte_files = {fdid: blte([("N", data)]) for fdid, data in plain.items()}
        self.blte_files.update(raw or {})
        self._index = FakeIndex(self.blte_files)
        self._archives = FakeArchives(self.blte_files)

    def __enter__(self) -> FakeStorage:
        """Enter the context.

        Returns:
            This object.
        """
        return self

    def __exit__(self, *_args: object) -> None:
        """Leave the context."""

    @staticmethod
    def ekey(fdid: int) -> bytes:
        """Make the fake encoding key of a FileDataID.

        Args:
            fdid: FileDataID.

        Returns:
            The key.
        """
        return fdid.to_bytes(8, "big")

    def locate_fdids(self, fdids: object) -> dict[int, bytes]:
        """Resolve FileDataIDs.

        Args:
            fdids: Iterable of FileDataIDs.

        Returns:
            Encoding keys of the known ones.
        """
        return {fdid: self.ekey(fdid) for fdid in fdids if fdid in self.blte_files}

    def locate_local_fdids(self, fdids: object) -> dict[int, bytes]:
        """Resolve FileDataIDs locally (same as `locate_fdids`).

        Args:
            fdids: Iterable of FileDataIDs.

        Returns:
            Encoding keys of the known ones.
        """
        return self.locate_fdids(fdids)

    def read_fdid(self, fdid: int) -> bytes:
        """Read a file.

        Args:
            fdid: FileDataID.

        Returns:
            File bytes.

        Raises:
            MissingFileError: If the file does not exist.
        """
        if fdid not in self.plain:
            raise MissingFileError("missing")
        return self.plain[fdid]


# ---------------------------------------------------------------------------------------------------------------------
# Tables


def table_spec(layout_hash: int, id_col: int | None) -> probe_tables.TableSpec:
    """Make a small spec for the synthetic table.

    Args:
        layout_hash: Layout hash the spec expects.
        id_col: Inline id column or None.

    Returns:
        A spec with an id, a float triple, a flags column, a pallet column and a common column.
    """
    columns = [
        probe_tables.ColumnSpec("Pos", 1, "float", 3),
        probe_tables.ColumnSpec("Flags", 2, stat="flags"),
        probe_tables.ColumnSpec("Kind", 3, stat="distinct"),
        probe_tables.ColumnSpec("Rare", 4),
    ]
    return probe_tables.TableSpec("Synthetic", 1, frozenset({layout_hash}), 5, id_col=id_col, columns=tuple(columns))


def synthetic_table(layout_hash: int = 0xAABBCCDD, encrypted: int = 1) -> bytes:
    """Build the synthetic table used by the table tests.

    Record (18 bytes): u32 id at bit 0, three floats at bit 32, an 8-bit flags field at bit 128, a 2-bit pallet index
    at bit 136, and a common-data column with no record bits.

    Args:
        layout_hash: Layout hash to write.
        encrypted: Records of the encrypted second section (0 for none).

    Returns:
        The table bytes.
    """
    columns = [
        (0, 32, 0, 0, 0),
        (32, 96, 0, 0, 0),
        (128, 8, 0, 1, 0),
        (136, 2, 16, 3, 0),
        (138, 0, 8, 2, 7),
    ]
    pallet = struct.pack("<4I", 10, 20, 30, 40)
    common = struct.pack("<2I", 5, 9)
    records = []
    for row_id, (flags, pallet_index) in zip((101, 102, 103), ((0x3, 0), (0x1, 2), (0x3, 3))):
        record = bytearray(18)
        record[0:4] = struct.pack("<I", row_id)
        record[4:16] = struct.pack("<3f", row_id * 1.5, -2.0, 3.25)
        record[16] = flags
        record[17] = pallet_index
        records.append(bytes(record))
    return build_wdc5(
        columns,
        records,
        [101, 102, 103],
        record_size=18,
        layout_hash=layout_hash,
        pallet=pallet,
        common=common,
        encrypted_records=encrypted,
    )


def test_table_header_and_sections() -> None:
    """Header, section headers, key lookup values and the size cross-check."""
    data = synthetic_table()
    header = probe_tables.parse_header(data)
    check(header["magic"] == "WDC5", "magic")
    check(header["record_count"] == 4 and header["record_size"] == 18, "counts")
    check(header["layout_hash"] == 0xAABBCCDD and header["table_hash"] == 0x6613BED3, "hashes")
    check(header["section_count"] == 2 and header["field_count"] == 5, "section and field counts")
    sections = probe_tables.parse_sections(data, header)
    check(sections[0]["record_count"] == 3 and sections[0]["tact_key_hash"] == 0, "clear section")
    check(sections[1]["tact_key_hash"] == 0x1122334455667788, "key lookup value")
    arithmetic = probe_tables.header_arithmetic(header, sections)
    check(arithmetic["delta_with_field_count"] == 0, "header size cross-check")
    check(arithmetic["storage_info_entries"] == 5, "storage entries")
    short_failed = False
    try:
        probe_tables.parse_header(data[:100])
    except ValueError:
        short_failed = True
    check(short_failed, "short header is rejected")


def test_table_decode() -> None:
    """Rows decode through the importer helpers; the common column is reported, not guessed."""
    data = synthetic_table()
    report, decoded = probe_tables.analyze_table(table_spec(0xAABBCCDD, 0), data, limit=100)
    check(decoded is not None, "decoded")
    check(decoded.ids == [101, 102, 103], "ids")
    decode = report["decode"]
    check(decode["rows_total_unencrypted"] == 3 and decode["rows_decoded"] == 3, "row counts")
    check(decode["columns"]["Flags"]["histogram"] == {"0x1": 1, "0x3": 2}, "flags histogram")
    check(decode["columns"]["Kind"]["min"] == 10 and decode["columns"]["Kind"]["max"] == 40, "pallet values")
    components = decode["columns"]["Pos"]["components"]
    check(components[0]["min"] == 151.5 and components[0]["max"] == 154.5, "float component range")
    check(decode["undecodable_columns"]["Rare"]["reason"] == "common_data_not_read_by_db2py", "common column")
    check(decode["undecodable_columns"]["Rare"]["default_value"] == 7, "common default is shown, not histogrammed")
    check(decode["undecodable_columns"]["Rare"]["override_pairs"] == 1, "common override pairs")
    key_rows = report["sections"]
    check(key_rows[1]["key_is_zero"] is False and key_rows[1]["importer_knows_key"] is False, "key flags")
    check(report["layout_hash_matches_scout"] is True, "layout hash matches")
    json.dumps(report)


def test_table_decode_by_id_list_and_mismatch() -> None:
    """Ids from the id list, and a layout mismatch reports reasons instead of decoding."""
    data = synthetic_table()
    _report, decoded = probe_tables.analyze_table(table_spec(0xAABBCCDD, None), data, limit=2)
    check(decoded.ids == [101, 102], "id list ids and the row limit")
    report, decoded = probe_tables.analyze_table(table_spec(0x11111111, None), data, limit=100)
    check(decoded.ids == [], "nothing decoded on mismatch")
    check("layout_hash_differs_from_scout" in report["decode"]["problems"], "mismatch reason")


def test_table_partial_read() -> None:
    """A table with an encrypted tail block is read up to that block."""
    data = synthetic_table()
    raw = blte([("N", data[:300]), ("E", b"\x00" * 50)])
    storage = FakeStorage({}, raw={9: raw})
    body, status = probe_tables.read_table_bytes(storage, storage.ekey(9))
    check(status == "truncated_at_encrypted_block" and body == data[:300], "partial read")
    body, status = probe_tables.read_table_bytes(FakeStorage({9: data}), FakeStorage.ekey(9))
    check(status == "complete" and body == data, "complete read")
    _body, status = probe_tables.read_table_bytes(FakeStorage({}), FakeStorage.ekey(1))
    check(status == "not_in_local_index", "missing local index entry")


def test_tables_run_and_summary() -> None:
    """`run` over a fake storage, JSON round trip and the Markdown summary."""
    spec = probe_tables.TABLES[-1]
    synthetic = synthetic_table(layout_hash=next(iter(spec.layout_hashes)))
    storage = FakeStorage({spec.fdid: synthetic})
    document = json.loads(json.dumps(probe_tables.run(storage, 100, None)))
    entry = document["tables"][spec.name]
    check(entry["status"] == "complete" and entry["header"]["record_count"] == 4, "run entry")
    check("layout_hash_matches_scout" in entry and entry["layout_hash_matches_scout"] is True, "scout hash match")
    check(document["tables"]["TaxiNodes"]["status"] == "not_resolvable", "absent table")
    check("field_count_differs_from_scout" in entry["decode"]["problems"], "column count mismatch reported")
    text = summarize.render_tables(document)
    check("LiquidType" in text and "not_resolvable" in text, "summary text")


# ---------------------------------------------------------------------------------------------------------------------
# Terrain


def mh2o_instance(
    liquid: int, lvf: int, x: int, y: int, width: int, height: int, exists_at: int, vertices_at: int
) -> bytes:
    """Pack one MH2O instance.

    Args:
        liquid: Liquid type.
        lvf: Format or object value.
        x: Rectangle x offset.
        y: Rectangle y offset.
        width: Rectangle width.
        height: Rectangle height.
        exists_at: Bitmap offset.
        vertices_at: Vertex data offset.

    Returns:
        24 bytes.
    """
    return struct.pack("<HHffBBBBII", liquid, lvf, 0.0, 1.0, x, y, width, height, exists_at, vertices_at)


def synthetic_mh2o() -> bytes:
    """Build an MH2O payload with a full instance, a partial one with a 1-byte bitmap and one with an 8-byte bitmap.

    Returns:
        The payload.
    """
    header = bytearray(probe_terrain.MH2O_HEADER_BYTES)
    absolute, _relative = probe_terrain.rect_masks(2, 1, 3, 2)
    instances = [
        mh2o_instance(5, 0, 0, 0, 8, 8, 3160, 3177),
        mh2o_instance(5, 0, 2, 1, 3, 2, 3168, 3582),
        mh2o_instance(7, 0, 2, 1, 3, 2, 3169, 3642),
    ]
    for chunk, offset in enumerate((3072, 3096, 3120)):
        attributes = 3144 if chunk == 0 else 0
        struct.pack_into("<3I", header, chunk * 12, offset, 1, attributes)
    body = b"".join(instances) + b"\x00" * 16 + b"\xff" * 8 + b"\x3f" + struct.pack("<Q", absolute)
    body += b"\x00" * (405 + 60 + 60)
    return bytes(header) + body


def test_mh2o_bitmap_inference() -> None:
    """The measured bitmap length for a full and two partial rectangles, with both candidate rules."""
    payload = synthetic_mh2o()
    scan = probe_terrain.scan_mh2o(payload)
    gaps = [instance["gap"] for instance in scan["instances"]]
    check(gaps == [8, 1, 8], f"measured gaps {gaps}")
    stats = probe_terrain.TerrainStats()
    stats.add_mh2o(memoryview(payload))
    check(stats.instances == 3 and stats.full_instances == 1 and stats.partial_instances == 2, "instance counts")
    check(stats.full_gaps == Counter({8: 1}), "full rectangle measures 8 bytes")
    check(stats.partial_fit == Counter({"rect_only": 1, "chunk_only": 1}), f"fit {stats.partial_fit}")
    check(stats.partial_mask["all_ones_rel_only"] == 1 and stats.partial_mask["all_ones_abs_only"] == 1, "mask evidence")
    check(stats.layers_per_chunk == Counter({0: 253, 1: 3}), "layers per chunk")
    check(stats.attributes_zero_with_layers == 2, "layers without attributes")
    check(stats.liquid_types == Counter({5: 2, 7: 1}), "liquid types")
    check(stats.vertex_formats == Counter({0: 3}), "vertex formats")
    check(probe_terrain.scan_mh2o(b"\x00" * 10)["errors"] == {"short_header_table": 1}, "short payload")
    absolute, relative = probe_terrain.rect_masks(0, 0, 8, 2)
    check(absolute == relative == 0xFFFF, "rectangle at the origin spanning the width is ambiguous")
    check(probe_terrain.classify_mask(0, absolute, relative) == "zero_mask", "zero mask")


def mcnk_payload(flags: int, holes_low: int = 0, high: bytes = b"\x00" * 8) -> bytes:
    """Build a 0x80 byte MCNK header.

    Args:
        flags: Header flags.
        holes_low: Low-resolution hole mask.
        high: Eight high-resolution hole bytes.

    Returns:
        The payload.
    """
    payload = bytearray(0x80)
    struct.pack_into("<I", payload, 0, flags)
    payload[0x14:0x1C] = high
    struct.pack_into("<H", payload, 0x3C, holes_low)
    return bytes(payload)


def test_terrain_root_and_obj0() -> None:
    """MCNK flag and hole counters, MODF and MDDF histograms, and ids shared between tiles."""
    tile_a = probe_common.TileRef(1, 10, 10, 100, 101)
    tile_b = probe_common.TileRef(1, 11, 10, 102, 103)
    root = (
        wchunk("MCNK", mcnk_payload(0x10002, high=b"\x01" + b"\x00" * 7))
        + wchunk("MCNK", mcnk_payload(0x0, holes_low=0x8))
        + wchunk("MCNK", mcnk_payload(0x4))
        + wchunk("MH2O", synthetic_mh2o())
    )
    stats = probe_terrain.TerrainStats()
    stats.add_root(tile_a, root)
    check(stats.mcnk_total == 3, "mcnk total")
    check(stats.flag_bits[1] == 1 and stats.flag_bits[16] == 1 and stats.flag_bits[2] == 1, "flag bits")
    check(stats.high_holes_chunks == 1 and stats.low_holes_chunks == 1, "hole counters")
    check(stats.impass_by_map == Counter({1: 1}) and stats.impass_tiles_by_map == Counter({1: 1}), "impassable")
    check(stats.mh2o_tiles == 1 and stats.instances == 3, "mh2o in root")
    modf_a = struct.pack("<II12f4H", 7, 900, *([0.0] * 12), 0x4, 1, 0, 2048)
    modf_b = struct.pack("<II12f4H", 8, 901, *([0.0] * 12), 0x8, 0, 0, 1024)
    mddf = struct.pack("<II3f3fHH", 5, 700, *([0.0] * 6), 1024, 0x40)
    obj0_a = wchunk("MODF", modf_a + modf_b) + wchunk("MDDF", mddf)
    obj0_b = wchunk("MODF", modf_a) + wchunk("MDDF", mddf + mddf)
    stats.add_obj0(tile_a, obj0_a)
    stats.add_obj0(tile_b, obj0_b)
    result = json.loads(json.dumps(stats.to_json()))
    modf = result["modf"]
    check(modf["records"] == 3 and modf["flag_counts"] == {"0x4": 2, "0x8": 1}, "modf flags")
    check(modf["scale_raw_when_flag_0x4_set"] == {"2048": 2}, "scale with flag 0x4")
    check(modf["scale_raw_when_flag_0x4_clear"] == {"1024": 1}, "scale without flag 0x4")
    check(modf["unique_ids"] == 2 and modf["unique_ids_in_more_than_one_tile"] == 1, "ids shared between tiles")
    mddf_result = result["mddf"]
    check(mddf_result["records"] == 3 and mddf_result["scale_min"] == 1024 and mddf_result["scale_max"] == 1024, "mddf")
    check(mddf_result["unique_ids_in_more_than_one_tile"] == 1 and mddf_result["same_tile_duplicate_records"] == 1, "mddf ids")
    check(probe_terrain.analyze_mcnk(b"\x00" * 10) is None, "short MCNK")


def synthetic_wdt(tiles: list[tuple[int, int, int, int]]) -> bytes:
    """Build a WDT with a MAID chunk.

    Args:
        tiles: `(x, y, root_fdid, obj0_fdid)` per populated slot.

    Returns:
        The WDT bytes.
    """
    records = [[0] * 8 for _ in range(4096)]
    for x, y, root, obj0 in tiles:
        records[y * 64 + x][0] = root
        records[y * 64 + x][1] = obj0
    payload = b"".join(struct.pack("<8I", *record) for record in records)
    return wchunk("MAID", payload)


def test_sampling_is_seeded() -> None:
    """The sampler is deterministic, bounded, spread over maps and builds neighbour pairs."""
    index = {
        map_id: {
            (x, y): probe_common.TileRef(map_id, x, y, 1, 2) for x in range(10, 16) for y in range(10, 16)
        }
        for map_id in (0, 1, 2, 3)
    }
    first, pairs = probe_common.sample_tiles(index, 20, 5)
    second, _ = probe_common.sample_tiles(index, 20, 5)
    other, _ = probe_common.sample_tiles(index, 20, 6)
    check(first == second and len(first) == 20, "same seed, same sample, bounded")
    check(first != other, "different seed, different sample")
    check({tile.map_id for tile in first} == {0, 1, 2, 3}, "spread over maps")
    check(pairs > 0, "adjacent pairs")


def synthetic_world() -> tuple[dict[int, bytes], dict[int, int]]:
    """Build files for four tiny maps and the models they place.

    Returns:
        `(files, wdt_fdids)`.
    """
    files: dict[int, bytes] = {}
    wdt_fdids: dict[int, int] = {}
    wmo_root = wchunk("MOHD", wmo_root_mohd()) + wchunk("MODI", struct.pack("<2I", 11, 12))
    wmo_root += wchunk("MODS", b"\x00" * 32) + wchunk("MODD", struct.pack("<I", 1) + b"\x00" * 36)
    wmo_root += wchunk("GFID", struct.pack("<3I", 5000, 5001, 5002))
    files[4000] = wmo_root
    files[5000] = wmo_group_file()
    files[5001] = wmo_group_file(mpy2=True)
    files[6000] = m2_file()
    for map_id in range(4):
        base = 100 * (map_id + 1)
        tiles = [(10, 10, base, base + 1), (11, 10, base + 2, base + 3)]
        wdt_fdids[map_id] = base - 50
        files[base - 50] = synthetic_wdt(tiles)
        for _x, _y, root, obj0 in tiles:
            files[root] = wchunk("MCNK", mcnk_payload(0x2)) + wchunk("MH2O", synthetic_mh2o())
            modf = struct.pack("<II12f4H", 4000, 900 + map_id, *([0.0] * 12), 0x8, 0, 0, 0)
            mddf = struct.pack("<II3f3fHH", 6000, 800, *([0.0] * 6), 1024, 0x40)
            files[obj0] = wchunk("MODF", modf) + wchunk("MDDF", mddf)
    return files, wdt_fdids


def test_terrain_and_models_run() -> None:
    """Both probes over a fake storage: sections present, JSON-serializable, summary renders."""
    files, wdt_fdids = synthetic_world()
    storage = FakeStorage(files)
    deadline = probe_common.Deadline(60)
    terrain = json.loads(json.dumps(probe_terrain.run(storage, 8, 3, wdt_fdids, deadline)))
    check(terrain["tiles_sampled"] == 8 and terrain["maps_sampled"] == 4, "terrain sample")
    check(terrain["mcnk"]["impassable_bit_0x2"] == 8, "impassable chunks")
    check(terrain["mh2o"]["instances"] == 24, "liquid instances")
    check(terrain["modf"]["unique_ids_in_more_than_one_tile"] == 4, "shared unique ids")
    check("MH2O" in summarize.render_terrain(terrain), "terrain summary")
    models = json.loads(json.dumps(probe_models.run(storage, 10, 8, 3, wdt_fdids, deadline)))
    check(models["distinct_wmo_roots_placed"] == 1 and models["distinct_m2_placed"] == 1, "placed models")
    check(models["m2"]["files"] == 1 and models["wmo_roots"]["files"] == 1, "model files")
    check(models["wmo_groups"]["files"] == 2, "wmo groups sampled")
    check("WMO groups" in summarize.render_models(models), "models summary")
    out_file = SCRIPTS.parent / "out" / "selftest-output.json"
    probe_common.write_json(out_file, models)
    check(json.loads(out_file.read_text(encoding="utf-8"))["probe"] == "models", "write_json round trip")
    out_file.unlink()
    missing = probe_common.Deadline(60)
    empty = probe_terrain.run(FakeStorage({}), 5, 1, {0: 1}, missing)
    check(empty is None, "no tile sampled")


# ---------------------------------------------------------------------------------------------------------------------
# Models


def m2_file(index_count: int = 6, index_offset: int = 0x130, max_index: int = 3, normals: int = 2) -> bytes:
    """Build a chunked M2 with a collision block.

    Args:
        index_count: Collision index count.
        index_offset: Collision index offset.
        max_index: Largest index value written.
        normals: Normal count.

    Returns:
        The file bytes (MD21 chunk wrapping an MD20 block).
    """
    md20 = bytearray(0x130)
    md20[0:4] = b"MD20"
    struct.pack_into("<I", md20, 4, 272)
    pos_offset = 0x130 + 12
    normal_offset = pos_offset + 48
    struct.pack_into("<6I", md20, 0xD8, index_count, index_offset, 4, pos_offset, normals, normal_offset)
    indices = struct.pack("<6H", 0, 1, 2, 1, 2, max_index)
    body = indices + b"\x00" * (48 + 24)
    return fchunk("MD21", bytes(md20) + body) + fchunk("SFID", b"\x00" * 4)


def test_m2_header_reads() -> None:
    """Collision arrays at 0xD8 to 0xEC, bounds checks and the index check."""
    info = probe_models.analyze_m2(m2_file())
    check(info["magic"] == "MD21" and info["version"] == 272, "magic and version")
    check(info["indices"] == (6, 0x130) and info["positions"][0] == 4 and info["normals"][0] == 2, "array pairs")
    check(info["indices_inside"] and info["positions_inside"] and info["normals_inside"], "inside the MD20 block")
    check(info["triangle_multiple_of_3"] and info["normals_equal_triangles"], "normals match triangles")
    check(info["indices_below_vertices"] and info["max_index"] == 3, "indices below vertex count")
    check(info["chunk_ids"] == ["MD21", "SFID"], "chunk ids")
    bad = probe_models.analyze_m2(m2_file(max_index=9))
    check(bad["indices_below_vertices"] is False, "index past vertex count")
    outside = probe_models.analyze_m2(m2_file(index_offset=0x1000))
    check(outside["indices_inside"] is False, "offset outside the block")
    raw = probe_models.analyze_m2(m2_file()[8:8 + 0x130 + 72])
    check(raw["magic"] == "MD20" and raw["version"] == 272 and raw["chunk_ids"] == [], "raw MD20 file")
    check(probe_models.analyze_m2(b"\x00" * 40)["error"] == "no_md20", "not an M2")
    short = fchunk("MD21", b"MD20" + b"\x00" * 20)
    check(probe_models.analyze_m2(short)["error"] == "short_md20", "short header")
    stats = probe_models.ModelStats()
    stats.add_m2(m2_file())
    stats.add_m2(m2_file(index_count=0, normals=0))
    result = json.loads(json.dumps(stats.to_json()))["m2"]
    check(result["with_zero_collision_triangles"] == 1 and result["share_with_zero_collision"] == 0.5, "zero share")
    check(result["md20_version_counts"] == {"272": 2}, "version histogram")
    check(result["checks_models_with_collision"]["all_bounds_ok"] == 1, "all bounds ok")


def wmo_group_file(mpy2: bool = False) -> bytes:
    """Build a WMO group file with MOVI, face attributes, MOBN and MLIQ.

    Args:
        mpy2: Use MPY2 (u16 flags and material) instead of MOPY.

    Returns:
        The file bytes.
    """
    header = bytearray(68)
    struct.pack_into("<I", header, 8, 0x8 | 0x1)
    struct.pack_into("<I", header, 52, 15)
    mliq = struct.pack("<IIII3fH", 2, 2, 1, 1, 0.0, 0.0, 0.0, 0) + b"\x00" * 32 + bytes([0x02])
    if mpy2:
        faces = struct.pack("<HHHH", 0x0008, 0xFFFF, 0x0004, 0x0001)
        face_chunk = wchunk("MPY2", faces)
    else:
        faces = bytes([0x20, 0x00, 0x04, 0xFF])
        face_chunk = wchunk("MOPY", faces)
    movi = wchunk("MOVI", struct.pack("<6H", 0, 1, 2, 1, 2, 3))
    inner = bytes(header) + movi + face_chunk + wchunk("MOBN", b"\x00" * 4) + wchunk("MLIQ", mliq)
    return wchunk("MVER", struct.pack("<I", 17)) + wchunk("MOGP", inner)


def wmo_root_mohd() -> bytes:
    """Build a 64 byte MOHD with 2 groups, 2 doodad names, 1 definition and 1 set.

    Returns:
        The payload.
    """
    payload = bytearray(64)
    struct.pack_into("<9I", payload, 0, 3, 2, 0, 0, 2, 1, 1, 0, 77)
    struct.pack_into("<2H", payload, 60, 0x4, 0)
    return bytes(payload)


def test_wmo_group_histogram() -> None:
    """Chunk ids, the joint (flags, material) histogram and the faces kept by each candidate rule."""
    stats = probe_models.ModelStats()
    stats.add_group(wmo_group_file())
    result = json.loads(json.dumps(stats.to_json()))["wmo_groups"]
    pairs = {(row[0], row[1], row[2]): row[3] for row in result["face_pair_rows_kind_flags_material_class_faces"]}
    check(pairs == {("MOPY", 0x04, "ff"): 1, ("MOPY", 0x20, "other"): 1}, f"joint histogram {pairs}")
    rules = result["faces_kept_by_rule"]
    check(rules == {"ac_rule": 2, "faces": 2, "marker_material": 1, "marker_only": 1, "tc_only": 1, "tc_rule": 1}, f"rules {rules}")
    check(result["subchunk_file_counts"] == {"MLIQ": 1, "MOBN": 1, "MOPY": 1, "MOVI": 1}, "subchunks")
    check(result["bsp_flag_0x1_vs_mobn_present"] == {"True,True": 1}, "bsp vs mobn")
    check(result["group_liquid_field_value_and_has_mliq"] == {"15,True": 1}, "liquid field")
    check(result["legacy_type_of_group_liquid_15"].get("first_equals_last") == 1, "legacy type of liquid 15")
    check(result["groups_where_face_count_differs_from_movi"] == 0, "face count matches MOVI")
    stats = probe_models.ModelStats()
    stats.add_group(wmo_group_file(mpy2=True))
    result = json.loads(json.dumps(stats.to_json()))["wmo_groups"]
    pairs = {(row[0], row[1], row[2]): row[3] for row in result["face_pair_rows_kind_flags_material_class_faces"]}
    check(pairs == {("MPY2", 0x08, "ffff"): 1, ("MPY2", 0x04, "other"): 1}, f"mpy2 histogram {pairs}")
    check(result["faces_kept_by_rule"]["marker_material"] == 1 and result["faces_kept_by_rule"]["tc_and_marker"] == 1, "mpy2 rules")
    broken = probe_models.analyze_wmo_group(wchunk("MVER", b"\x11\x00\x00\x00"))
    check(broken["error"] == "no_mogp", "group without MOGP")
    check(probe_models.liquid_tile_nibbles(b"\x00" * 5) is None, "short MLIQ")


def test_wmo_root_reads() -> None:
    """MOHD flags and counts, doodad name mode and the level-of-detail-0 group ids."""
    files, _ = synthetic_world()
    info = probe_models.analyze_wmo_root(files[4000])
    check(info["flags"] == 4 and info["groups"] == 2 and info["doodad_names"] == 2, "mohd fields")
    check(info["doodad_defs"] == 1 and info["doodad_sets"] == 1, "doodad counts")
    check(info["name_mode"] == "file_ids" and info["modi_entries"] == 2, "name mode")
    check(info["modd_names_in_range"] is True and info["mods_records"] == 1 and info["modd_records"] == 1, "doodad records")
    check(info["lod0_group_fdids"] == [5000, 5001], "first num_groups GFID entries only")
    stats = probe_models.ModelStats()
    groups = stats.add_root(files[4000])
    check(groups == [5000, 5001], "root returns group ids")
    result = json.loads(json.dumps(stats.to_json()))["wmo_roots"]
    check(result["mohd_flag_bit_counts"] == {"2": 1} and result["doodad_name_mode"] == {"file_ids": 1}, "root histograms")
    check(result["doodad_sets"]["sum"] == 1 and result["count_mismatches"] == {}, "counts match")
    check(probe_models.analyze_wmo_root(wchunk("MVER", b"\x11\x00\x00\x00"))["error"] == "no_mohd", "root without MOHD")


def test_helpers() -> None:
    """Histogram keys, WDT overrides and the deadline."""
    counter = Counter({(1, 2): 3, (0, 1): 4})
    check(probe_common.histogram(counter) == {"0,1": 4, "1,2": 3}, "tuple keys")
    check(probe_common.histogram(Counter({2: 1, 16: 5}), as_hex=True) == {"0x2": 1, "0x10": 5}, "hex keys")
    capped = probe_common.histogram(Counter({1: 5, 2: 4, 3: 1}), cap=2)
    check(capped["_other"] == 1 and capped["_distinct"] == 3, "capped histogram")
    check(probe_common.parse_wdt_overrides(["5=60"]) == {5: 60}, "wdt override")
    bad = False
    try:
        probe_common.parse_wdt_overrides(["x"])
    except ValueError:
        bad = True
    check(bad, "bad wdt override")
    check(probe_common.Deadline(0).expired(), "spent deadline")


TESTS = [
    test_table_header_and_sections,
    test_table_decode,
    test_table_decode_by_id_list_and_mismatch,
    test_table_partial_read,
    test_tables_run_and_summary,
    test_mh2o_bitmap_inference,
    test_terrain_root_and_obj0,
    test_sampling_is_seeded,
    test_terrain_and_models_run,
    test_m2_header_reads,
    test_wmo_group_histogram,
    test_wmo_root_reads,
    test_helpers,
]


def main() -> int:
    """Run every test.

    Returns:
        0 when all pass, 1 otherwise.
    """
    failed = 0
    for test in TESTS:
        try:
            test()
        except Exception:  # noqa: BLE001
            failed += 1
            print(f"FAIL {test.__name__}")
            traceback.print_exc()
        else:
            print(f"ok   {test.__name__}")
    print(f"{len(TESTS) - failed} of {len(TESTS)} tests passed, {CHECKS} checks run")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
