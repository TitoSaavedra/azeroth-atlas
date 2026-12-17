"""Shared helpers for the m2 format probes (read-only; numbers only in every output).

The three probes (`probe_tables.py`, `probe_terrain.py`, `probe_models.py`) import this module. It holds the argument
parser, the storage opener, the batched file reader, the seeded tile sampler, the raw placement parsers and the JSON
writer. The probes never write anywhere except their `--out` file.

Exit codes shared by every probe:
    0 done, 1 unexpected error, 2 bad arguments, 3 client storage cannot be opened, 4 nothing to sample,
    5 the `--out` file cannot be written.
"""

from __future__ import annotations

import argparse
import json
import random
import sys
import time
from collections import Counter
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from struct import Struct
from typing import Any

from wowread.errors import FormatError, WowReadError
from wowread.storage import CascStorage
from wowread.wdt import iter_chunks, parse_maid

EXIT_OK = 0
EXIT_FAILURE = 1
EXIT_USAGE = 2
EXIT_STORAGE = 3
EXIT_NO_DATA = 4
EXIT_OUTPUT = 5

DEFAULT_SEED = 20261210
DEFAULT_MAX_SECONDS = 480.0

# Open-world WDT FileDataIDs already seen in the local client (forever-maps findings). Map id -> WDT FileDataID.
DEFAULT_WDT_FDIDS: dict[int, int] = {
    0: 775971,
    1: 782779,
    2868: 6402491,
    2980: 7090844,
    2991: 7198644,
    2995: 7245741,
    2997: 7251908,
    3021: 7456538,
}

MODF_STRUCT = Struct("<II12f4H")
MDDF_STRUCT = Struct("<II3f3fHH")
MODF_FLAG_FDID_NAME = 0x8
MODF_FLAG_HAS_SCALE = 0x4
MDDF_FLAG_FDID_NAME = 0x40
_FORWARD_CHUNK_HEADER = Struct("<4sI")


def eprint(message: str) -> None:
    """Write one line to stderr.

    Args:
        message: Text to print.
    """
    print(message, file=sys.stderr)


class Deadline:
    """Wall-clock budget so a probe stops sampling before the ten-minute limit."""

    def __init__(self, seconds: float) -> None:
        """Start the clock.

        Args:
            seconds: Budget in seconds. Values at or below zero mean the budget is already spent.
        """
        self._end = time.monotonic() + seconds

    def expired(self) -> bool:
        """Return whether the budget is spent.

        Returns:
            True once the budget has run out.
        """
        is_spent = time.monotonic() >= self._end
        return is_spent


def build_parser(description: str, default_limit: int) -> argparse.ArgumentParser:
    """Create the argument parser shared by the probes.

    Args:
        description: One-line description shown by `--help`.
        default_limit: Default for `--limit`.

    Returns:
        A parser with `wow_root`, `--product`, `--out`, `--limit`, `--seed` and `--max-seconds`.
    """
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("wow_root", type=Path, help="client install root (folder with Data/ and .build.info)")
    parser.add_argument("--product", default="wowf", help="TACT product code (default: wowf)")
    parser.add_argument("--out", type=Path, required=True, help="JSON file to write")
    parser.add_argument("--limit", type=int, default=default_limit, help=f"sample bound (default: {default_limit})")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED, help=f"random seed (default: {DEFAULT_SEED})")
    parser.add_argument(
        "--max-seconds",
        type=float,
        default=DEFAULT_MAX_SECONDS,
        help=f"stop sampling after this many seconds (default: {DEFAULT_MAX_SECONDS:g})",
    )
    return parser


def open_storage(wow_root: Path, product: str) -> CascStorage:
    """Open the local CASC storage read-only.

    Args:
        wow_root: Client install root.
        product: TACT product code.

    Returns:
        An open `CascStorage`. The caller closes it.

    Raises:
        OSError: If a client file cannot be read.
        WowReadError: If the build info, config or indices are malformed.
    """
    storage = CascStorage(wow_root, product)
    return storage


def write_json(out_path: Path, document: dict[str, Any]) -> None:
    """Write the result document, creating the parent folder.

    Args:
        out_path: Destination file.
        document: JSON-serializable result.

    Raises:
        OSError: If the file cannot be written.
    """
    out_path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(document, indent=1, sort_keys=False)
    out_path.write_text(text + "\n", encoding="utf-8")


def format_key(key: Any, *, as_hex: bool = False) -> str:
    """Turn a histogram key into a stable JSON key.

    Args:
        key: An int, a tuple or a string.
        as_hex: Write ints as `0x` hex instead of decimal.

    Returns:
        The key as text. Tuples join their parts with a comma.
    """
    if isinstance(key, tuple):
        text = ",".join(format_key(part, as_hex=as_hex) for part in key)
        return text
    if isinstance(key, int) and as_hex:
        return f"0x{key:x}"
    return str(key)


def histogram(counter: Counter, *, as_hex: bool = False, cap: int | None = None) -> dict[str, int]:
    """Convert a Counter into a JSON dict, sorted by key.

    Args:
        counter: Counts by key.
        as_hex: Write int keys as hex.
        cap: Keep only the `cap` most frequent keys and add the rest under `_other` (None keeps all).

    Returns:
        A dict from key text to count. `_distinct` holds the number of distinct keys when `cap` dropped any.
    """
    items = list(counter.items())
    dropped = 0
    if cap is not None and len(items) > cap:
        items.sort(key=lambda item: (-item[1], str(item[0])))
        rest = items[cap:]
        items = items[:cap]
        dropped = sum(count for _, count in rest)
    try:
        items.sort(key=lambda item: item[0])
    except TypeError:
        items.sort(key=lambda item: str(item[0]))
    result = {format_key(key, as_hex=as_hex): count for key, count in items}
    if dropped:
        result["_other"] = dropped
        result["_distinct"] = len(counter)
    return result


def parse_wdt_overrides(values: Sequence[str]) -> dict[int, int]:
    """Parse repeated `--wdt MAP=FDID` arguments.

    Args:
        values: Strings of the form `2991=7198644`.

    Returns:
        Map id to WDT FileDataID.

    Raises:
        ValueError: If a value is not two integers joined by `=`.
    """
    result: dict[int, int] = {}
    for value in values:
        left, separator, right = value.partition("=")
        if not separator or not left.isdigit() or not right.isdigit():
            raise ValueError(f"expected MAP=FDID, got {value!r}")
        result[int(left)] = int(right)
    return result


def read_failure_name(exc: BaseException) -> str:
    """Name a read failure by its class only, so no client text reaches the output.

    Args:
        exc: The exception raised while reading a file.

    Returns:
        The exception class name.
    """
    return type(exc).__name__


def prefetch_fdids(storage: CascStorage, fdids: Iterable[int]) -> set[int]:
    """Resolve many FileDataIDs with one root pass per lookup kind, so later reads hit the caches.

    `CascStorage.read_fdid` scans the whole root for every FileDataID it has not cached, and it never caches a miss.
    Calling this once per batch and reading only the returned IDs avoids repeated scans.

    Args:
        storage: Open storage.
        fdids: FileDataIDs the caller is about to read. Zero is ignored.

    Returns:
        The FileDataIDs that resolve to a content key (preferred locale or any locally indexed variant).
    """
    wanted = {fdid for fdid in fdids if fdid > 0}
    if not wanted:
        return set()
    preferred = storage.locate_fdids(wanted)
    local = storage.locate_local_fdids(wanted)
    resolvable = set(preferred) | set(local)
    return resolvable


def read_batch(
    storage: CascStorage,
    fdids: Sequence[int],
    failures: Counter,
    deadline: Deadline | None = None,
) -> Iterator[tuple[int, bytes | None]]:
    """Read files one at a time after a single prefetch.

    Args:
        storage: Open storage.
        fdids: FileDataIDs to read, in order.
        failures: Counter that receives one count per failure, keyed by exception class name or `unresolved`.
        deadline: Optional budget. Reading stops when it expires.

    Yields:
        `(fdid, data)` pairs. `data` is None when the file could not be read.
    """
    resolvable = prefetch_fdids(storage, fdids)
    for fdid in fdids:
        if deadline is not None and deadline.expired():
            failures["deadline"] += 1
            return
        if fdid not in resolvable:
            failures["unresolved"] += 1
            yield fdid, None
            continue
        try:
            data = storage.read_fdid(fdid)
        except (WowReadError, OSError, ValueError) as exc:
            failures[read_failure_name(exc)] += 1
            yield fdid, None
            continue
        yield fdid, data


def chunks_lenient(data: bytes | memoryview) -> tuple[list[tuple[str, memoryview]], bool]:
    """Collect the top-level chunks of a reversed-id chunked file (ADT, WDT, WMO) up to any truncation.

    Args:
        data: File bytes.

    Returns:
        `(chunks, is_clean)` where `is_clean` is False when a chunk header or payload ran past the end of the file.
    """
    chunks: list[tuple[str, memoryview]] = []
    try:
        for chunk_id, payload in iter_chunks(data):
            chunks.append((chunk_id, payload))
    except FormatError:
        return chunks, False
    return chunks, True


def forward_chunks_lenient(data: bytes | memoryview) -> tuple[list[tuple[str, memoryview]], bool]:
    """Collect the top-level chunks of a forward-id chunked file (modern M2) up to any truncation.

    Args:
        data: File bytes.

    Returns:
        `(chunks, is_clean)` as in `chunks_lenient`.
    """
    view = memoryview(data)
    chunks: list[tuple[str, memoryview]] = []
    position = 0
    while position < len(view):
        if position + _FORWARD_CHUNK_HEADER.size > len(view):
            return chunks, False
        raw_id, size = _FORWARD_CHUNK_HEADER.unpack_from(view, position)
        start = position + _FORWARD_CHUNK_HEADER.size
        end = start + size
        if end > len(view):
            return chunks, False
        chunks.append((raw_id.decode("ascii", errors="replace"), view[start:end]))
        position = end
    return chunks, True


@dataclass(frozen=True, slots=True)
class TileRef:
    """One populated ADT slot of a map.

    Attributes:
        map_id: Map id.
        x: Column in the 64 x 64 grid.
        y: Row in the 64 x 64 grid.
        root_adt: FileDataID of the root ADT.
        obj0_adt: FileDataID of the `_obj0` ADT (0 when absent).
    """

    map_id: int
    x: int
    y: int
    root_adt: int
    obj0_adt: int


def tiles_from_wdt(map_id: int, wdt_bytes: bytes) -> dict[tuple[int, int], TileRef]:
    """List the populated tiles of one WDT through its `MAID` records.

    Args:
        map_id: Map id, copied into each tile.
        wdt_bytes: WDT file bytes.

    Returns:
        Tiles that have a root ADT, keyed by `(x, y)`. The record at index `y * 64 + x` belongs to ADT x, y.

    Raises:
        FormatError: If the WDT has no usable `MAID` chunk.
    """
    records = parse_maid(wdt_bytes)
    tiles: dict[tuple[int, int], TileRef] = {}
    for index, record in enumerate(records):
        if record is None or record.root_adt == 0:
            continue
        x = index % 64
        y = index // 64
        tiles[(x, y)] = TileRef(map_id, x, y, record.root_adt, record.obj0_adt)
    return tiles


def load_tile_index(
    storage: CascStorage,
    wdt_fdids: dict[int, int],
    failures: Counter,
    deadline: Deadline | None = None,
) -> dict[int, dict[tuple[int, int], TileRef]]:
    """Read the WDT of every wanted map and list its tiles.

    Args:
        storage: Open storage.
        wdt_fdids: Map id to WDT FileDataID.
        failures: Receives one count per unreadable WDT, keyed by exception class name.
        deadline: Optional budget.

    Returns:
        Map id to its tiles. Maps whose WDT cannot be read or has no tiles are left out.
    """
    map_ids = sorted(wdt_fdids)
    fdid_list = [wdt_fdids[map_id] for map_id in map_ids]
    index: dict[int, dict[tuple[int, int], TileRef]] = {}
    for map_id, (_fdid, data) in zip(map_ids, read_batch(storage, fdid_list, failures, deadline)):
        if data is None:
            continue
        try:
            tiles = tiles_from_wdt(map_id, data)
        except FormatError as exc:
            failures[read_failure_name(exc)] += 1
            continue
        if tiles:
            index[map_id] = tiles
    return index


def sample_tiles(
    tile_index: dict[int, dict[tuple[int, int], TileRef]],
    limit: int,
    seed: int,
) -> tuple[list[TileRef], int]:
    """Pick a seeded sample of tiles, spread over the maps, in clusters of adjacent tiles.

    Each round visits every map in id order. A visit picks one unpicked tile at random, then adds its unpicked east and
    south neighbours when they exist, so the sample has neighbouring tiles and ids shared across tile borders can show
    up. Candidates are sorted before the random choice so the sample depends only on the seed.

    Args:
        tile_index: Map id to its tiles.
        limit: Maximum number of tiles to return.
        seed: Random seed.

    Returns:
        `(tiles, adjacent_pairs)` where `adjacent_pairs` counts pairs of sampled tiles that share an edge.
    """
    rng = random.Random(seed)
    candidates = {map_id: sorted(tiles) for map_id, tiles in tile_index.items()}
    picked: dict[tuple[int, int, int], TileRef] = {}
    map_ids = sorted(candidates)
    progress = True
    while len(picked) < limit and progress:
        progress = False
        for map_id in map_ids:
            if len(picked) >= limit:
                break
            free = [xy for xy in candidates[map_id] if (map_id, xy[0], xy[1]) not in picked]
            if not free:
                continue
            progress = True
            x, y = free[rng.randrange(len(free))]
            for neighbour in ((x, y), (x + 1, y), (x, y + 1)):
                key = (map_id, neighbour[0], neighbour[1])
                if key in picked or neighbour not in tile_index[map_id] or len(picked) >= limit:
                    continue
                picked[key] = tile_index[map_id][neighbour]
    tiles = list(picked.values())
    pairs = 0
    for map_id, x, y in picked:
        if (map_id, x + 1, y) in picked:
            pairs += 1
        if (map_id, x, y + 1) in picked:
            pairs += 1
    return tiles, pairs


def parse_modf(payload: bytes | memoryview) -> list[tuple[int, int, int, int, int, int]]:
    """Read raw MODF records without any interpretation.

    Args:
        payload: MODF chunk payload.

    Returns:
        One `(name_id, unique_id, flags, doodad_set, name_set, raw_scale)` per whole 64-byte record.
    """
    records: list[tuple[int, int, int, int, int, int]] = []
    count = len(payload) // MODF_STRUCT.size
    for index in range(count):
        values = MODF_STRUCT.unpack_from(payload, index * MODF_STRUCT.size)
        records.append((values[0], values[1], values[14], values[15], values[16], values[17]))
    return records


def parse_mddf(payload: bytes | memoryview) -> list[tuple[int, int, int, int]]:
    """Read raw MDDF records without any interpretation.

    Args:
        payload: MDDF chunk payload.

    Returns:
        One `(name_id, unique_id, raw_scale, flags)` per whole 36-byte record.
    """
    records: list[tuple[int, int, int, int]] = []
    count = len(payload) // MDDF_STRUCT.size
    for index in range(count):
        values = MDDF_STRUCT.unpack_from(payload, index * MDDF_STRUCT.size)
        records.append((values[0], values[1], values[8], values[9]))
    return records


def read_obj0_placements(
    data: bytes | memoryview,
) -> tuple[list[tuple[int, int, int, int, int, int]], list[tuple[int, int, int, int]], list[str], bool]:
    """Read every MODF and MDDF record of one `_obj0` ADT.

    Args:
        data: `_obj0` ADT bytes.

    Returns:
        `(modf_records, mddf_records, chunk_ids, is_clean)` as returned by `parse_modf`, `parse_mddf` and
        `chunks_lenient`.
    """
    chunks, is_clean = chunks_lenient(data)
    modf: list[tuple[int, int, int, int, int, int]] = []
    mddf: list[tuple[int, int, int, int]] = []
    for chunk_id, payload in chunks:
        if chunk_id == "MODF":
            modf.extend(parse_modf(payload))
        elif chunk_id == "MDDF":
            mddf.extend(parse_mddf(payload))
    chunk_ids = [chunk_id for chunk_id, _ in chunks]
    return modf, mddf, chunk_ids, is_clean
