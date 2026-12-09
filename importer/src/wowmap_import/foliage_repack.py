"""Lossless Zstd repack of the foliage KTX2 atlas pages (`foliage-repack`).

The baked pages are uncompressed UASTC `TEXTURE_2D_ARRAY` KTX2 files (about 45 MB each). Their UASTC payload is
highly redundant (most layers are mostly empty), so a per-level Zstd supercompression shrinks them by one to two
orders of magnitude without touching a single block. This module:

- parses an uncompressed 2D-array KTX2 file (header, level index, DFD, KVD, SGD) with a small pure-Python reader;
- slices whole layers out of every mip level and writes new pages with `supercompressionScheme = 2` (Zstd), one
  Zstd frame per level, keeping the DFD and the KVD (`KTXwriter` is set to this tool);
- writes the new pages to `foliage/pages-z/`, never touching the old `foliage/pages/`;
- remaps the species page/layer base in `foliage/index.json` and in every `WTI1` tile (the species table and the
  draw-group pages), because the web client draws from the tile data.

The old `index.json` and tiles are backed up before anything is replaced, and the index is written last, so an
interrupted run can be rolled back by copying the backups over the originals.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import struct
import time
from collections import OrderedDict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import zstandard

from . import telemetry
from .foliage import FoliageTile, TileDrawGroup, build_wti_tile, parse_wti_tile

KTX2_IDENTIFIER = b"\xabKTX 20\xbb\r\n\x1a\n"
"""The twelve identifier bytes that open every KTX 2.0 file."""

KTX2_HEADER_BYTES = 80
"""Byte length of the KTX2 header."""

KTX2_LEVEL_INDEX_ENTRY_BYTES = 24
"""Byte length of one level index entry (`byteOffset`, `byteLength`, `uncompressedByteLength`)."""

SUPERCOMPRESSION_NONE = 0
"""KTX2 `supercompressionScheme` value for no supercompression."""

SUPERCOMPRESSION_ZSTD = 2
"""KTX2 `supercompressionScheme` value for Zstandard."""

KTX_WRITER_KEY = b"KTXwriter"
"""Key-value metadata entry that names the writer of a KTX2 file."""

KTX_WRITER_VALUE = b"wowmap-import foliage-repack\x00"
"""Value written under `KTXwriter` by this module (NUL-terminated, as libktx writes it)."""

DEFAULT_ZSTD_LEVEL = 19
"""Default Zstandard level for the repack and for future bakes."""

PAGES_Z_DIR = "pages-z"
"""Folder under `foliage/` that receives the Zstd pages (the old `pages/` folder is never touched)."""

INDEX_NAME = "index.json"
"""Name of the foliage index inside `foliage/`."""

INDEX_BACKUP_NAME = "index.pre-repack.json"
"""Backup of the index written before the repack replaces it."""

TILE_BACKUP_DIR = "pre-repack-tiles"
"""Backup folder for the original `WTI1` tiles, used for rollback when the repack writes in place."""

SUPERCOMPRESSION_MARKER = "zstd"
"""Value of the index `supercompression` field written by the repack."""

_HEADER = struct.Struct("<12s13I2Q")
_LEVEL_INDEX = struct.Struct("<3Q")
_KVD_LENGTH = struct.Struct("<I")

if _HEADER.size != KTX2_HEADER_BYTES or _LEVEL_INDEX.size != KTX2_LEVEL_INDEX_ENTRY_BYTES:
    raise RuntimeError("KTX2 struct sizes drifted from the specification")


@dataclass(frozen=True, slots=True)
class Ktx2Array:
    """An uncompressed or freshly supercompressed 2D-array KTX2 file, decoded into its parts.

    Attributes:
        vk_format: Vulkan format enum (0 for UASTC, which is described by the DFD).
        type_size: Type size in bytes (1 for UASTC).
        width: Base level width in texels.
        height: Base level height in texels.
        layers: Array layer count.
        levels: Level payloads, base level first (the KTX2 level index order). Each payload holds every layer of the
            level, concatenated layer by layer, with no padding between layers.
        dfd: Raw Data Format Descriptor bytes, kept verbatim.
        kvd: Raw key/value data bytes, kept verbatim (parse with `parse_kvd`).

    """

    vk_format: int
    type_size: int
    width: int
    height: int
    layers: int
    levels: tuple[bytes, ...]
    dfd: bytes
    kvd: bytes


@dataclass(frozen=True, slots=True)
class SpeciesMove:
    """Where one species lives before and after the repack.

    Attributes:
        index: Global species index (the `index` field of `foliage/index.json`).
        old_page: Page index in the current (uncompressed) layout.
        old_layer_base: First layer of the species inside `old_page`.
        new_page: Page index in the Zstd layout.
        new_layer_base: First layer of the species inside `new_page`.

    """

    index: int
    old_page: int
    old_layer_base: int
    new_page: int
    new_layer_base: int


@dataclass(frozen=True, slots=True)
class RepackPlan:
    """The complete page and species remap for one repack.

    Attributes:
        layers_per_species: Layers per species (`viewsPerSide` squared).
        layers_per_page: Layers per new page (a multiple of `layers_per_species`).
        moves: Every species, in new page order.
        new_pages: Species moves grouped by new page index, `new_pages[p]` being the members of page `p`.
        old_pages: Current page entries from `index.json`, keyed by page index.

    """

    layers_per_species: int
    layers_per_page: int
    moves: tuple[SpeciesMove, ...]
    new_pages: tuple[tuple[SpeciesMove, ...], ...]
    old_pages: Mapping[int, Mapping[str, Any]]


@dataclass(frozen=True, slots=True)
class RepackStats:
    """Summary of one repack run.

    Attributes:
        output_dir: Foliage directory the files were (or would have been) written to.
        dry_run: True when nothing was written.
        index_written: True when `index.json` and the tiles were rewritten (a full run, not a page subset).
        species: Species remapped.
        pages_written: New pages produced (written unless `dry_run`).
        old_bytes: Size of the uncompressed pages that were read.
        new_bytes: Size of the Zstd pages produced.

    """

    output_dir: Path
    dry_run: bool
    index_written: bool
    species: int
    pages_written: int
    old_bytes: int
    new_bytes: int


def _align(value: int, alignment: int) -> int:
    """Round `value` up to a multiple of `alignment`.

    Args:
        value: Non-negative offset.
        alignment: Positive alignment in bytes.

    Returns:
        The smallest multiple of `alignment` that is at least `value`.

    """
    return value + ((-value) % alignment)


def parse_ktx2_array(data: bytes | memoryview) -> Ktx2Array:
    """Decode an uncompressed 2D-array KTX2 file.

    Only files that can be repacked are accepted: a 2D array (`pixelDepth` 0, `faceCount` 1, `layerCount` at least 1),
    `supercompressionScheme` 0, no global data, and a level index that fits the file.

    Args:
        data: Complete KTX2 file contents.

    Returns:
        The decoded array; level payloads are copied out of `data`.

    Raises:
        ValueError: If the file is truncated, is not KTX2, is not a 2D array, is already supercompressed, or has
            offsets outside the file.

    """
    raw = bytes(data)
    if len(raw) < KTX2_HEADER_BYTES:
        raise ValueError(f"KTX2 file is {len(raw)} bytes, shorter than the {KTX2_HEADER_BYTES}-byte header")
    (
        identifier,
        vk_format,
        type_size,
        width,
        height,
        depth,
        layers,
        faces,
        level_count,
        scheme,
        dfd_offset,
        dfd_length,
        kvd_offset,
        kvd_length,
        sgd_offset,
        sgd_length,
    ) = _HEADER.unpack_from(raw, 0)
    if identifier != KTX2_IDENTIFIER:
        raise ValueError("not a KTX2 file: bad identifier")
    if scheme != SUPERCOMPRESSION_NONE:
        raise ValueError(f"supercompressionScheme {scheme} is not supported; only 0 (none) can be repacked")
    if depth != 0:
        raise ValueError(f"pixelDepth is {depth}; only 2D arrays (pixelDepth 0) can be repacked")
    if faces != 1:
        raise ValueError(f"faceCount is {faces}; only single-face textures can be repacked")
    if layers < 1:
        raise ValueError("layerCount is 0; only 2D arrays (layerCount >= 1) can be repacked")
    if width < 1 or height < 1:
        raise ValueError(f"invalid base size {width}x{height}")
    if level_count < 1:
        raise ValueError("levelCount is 0; a file without stored mip levels cannot be repacked")
    if sgd_length != 0 or sgd_offset != 0:
        raise ValueError("global supercompression data is present but the scheme is none; refusing to repack")
    level_table_end = KTX2_HEADER_BYTES + level_count * KTX2_LEVEL_INDEX_ENTRY_BYTES
    if level_table_end > len(raw):
        raise ValueError("level index runs past the end of the file")
    _check_range(raw, dfd_offset, dfd_length, "DFD")
    _check_range(raw, kvd_offset, kvd_length, "KVD")
    levels: list[bytes] = []
    for level in range(level_count):
        offset, byte_length, uncompressed = _LEVEL_INDEX.unpack_from(
            raw, KTX2_HEADER_BYTES + level * KTX2_LEVEL_INDEX_ENTRY_BYTES
        )
        if byte_length != uncompressed:
            raise ValueError(f"level {level} is {byte_length} bytes but {uncompressed} uncompressed; expected equal")
        _check_range(raw, offset, byte_length, f"level {level}")
        if byte_length % layers != 0:
            raise ValueError(f"level {level} is {byte_length} bytes, not a multiple of {layers} layers")
        levels.append(raw[offset : offset + byte_length])
    return Ktx2Array(
        vk_format=vk_format,
        type_size=type_size,
        width=width,
        height=height,
        layers=layers,
        levels=tuple(levels),
        dfd=raw[dfd_offset : dfd_offset + dfd_length],
        kvd=raw[kvd_offset : kvd_offset + kvd_length],
    )


def _check_range(data: bytes, offset: int, length: int, name: str) -> None:
    """Check that `[offset, offset + length)` lies inside `data`.

    Args:
        data: File contents.
        offset: Start offset.
        length: Byte length.
        name: Section name for the error message.

    Raises:
        ValueError: If the range runs past the end of the file.

    """
    if offset + length > len(data):
        raise ValueError(f"{name} at offset {offset} with length {length} runs past the {len(data)}-byte file")


def parse_kvd(kvd: bytes) -> list[tuple[bytes, bytes]]:
    """Split KTX2 key/value data into `(key, value)` pairs.

    Each entry is a 32-bit length, then `key NUL value`, then padding to a 4-byte boundary.

    Args:
        kvd: Raw key/value data.

    Returns:
        The pairs in file order; the value keeps its own trailing NUL when it has one.

    Raises:
        ValueError: If an entry is truncated or has no key terminator.

    """
    entries: list[tuple[bytes, bytes]] = []
    position = 0
    while position < len(kvd):
        if position + _KVD_LENGTH.size > len(kvd):
            raise ValueError("key/value data ends inside an entry length")
        (length,) = _KVD_LENGTH.unpack_from(kvd, position)
        position += _KVD_LENGTH.size
        if position + length > len(kvd):
            raise ValueError("key/value entry runs past the key/value data")
        item = kvd[position : position + length]
        position = _align(position + length, 4)
        key, separator, value = item.partition(b"\x00")
        if not separator:
            raise ValueError("key/value entry has no key terminator")
        entries.append((key, value))
    return entries


def encode_kvd(entries: Sequence[tuple[bytes, bytes]]) -> bytes:
    """Serialize `(key, value)` pairs into KTX2 key/value data.

    Args:
        entries: Pairs in the order they must be written.

    Returns:
        Raw key/value data, every entry padded to a 4-byte boundary.

    """
    out = bytearray()
    for key, value in entries:
        item = key + b"\x00" + value
        out += _KVD_LENGTH.pack(len(item))
        out += item
        out += b"\x00" * ((-len(out)) % 4)
    return bytes(out)


def with_writer_metadata(kvd: bytes) -> bytes:
    """Return the key/value data with `KTXwriter` set to this tool.

    An existing `KTXwriter` entry is replaced in place; otherwise one is appended. Every other entry is kept.

    Args:
        kvd: Raw key/value data of the source file.

    Returns:
        The updated raw key/value data.

    """
    entries = parse_kvd(kvd)
    updated = [(key, KTX_WRITER_VALUE if key == KTX_WRITER_KEY else value) for key, value in entries]
    if not any(key == KTX_WRITER_KEY for key, _ in entries):
        updated.append((KTX_WRITER_KEY, KTX_WRITER_VALUE))
    return encode_kvd(updated)


def encode_zstd_ktx2(array: Ktx2Array, zstd_level: int = DEFAULT_ZSTD_LEVEL) -> bytes:
    """Encode a 2D-array KTX2 file with one Zstd frame per mip level.

    The DFD is kept verbatim (its `bytesPlane` values are left as they are, as the current KTX2 specification
    describes). Levels are stored smallest first in the file while the level index stays base first. The header
    carries `supercompressionScheme` 2, and the level index carries the compressed and the uncompressed sizes.
    Supercompressed levels need no alignment padding.

    Args:
        array: The array to encode: format fields, `layers`, uncompressed `levels` (base first), DFD and KVD.
        zstd_level: Zstandard compression level (1 to 22).

    Returns:
        The complete KTX2 file.

    Raises:
        ValueError: If there are no levels or layers, a level does not hold a whole number of layers, or the
            Zstd level is out of range.

    """
    if not 1 <= zstd_level <= 22:
        raise ValueError(f"zstd_level must be between 1 and 22, got {zstd_level}")
    if array.layers < 1 or not array.levels:
        raise ValueError("an array needs at least one layer and one level")
    for level, payload in enumerate(array.levels):
        if len(payload) % array.layers != 0:
            raise ValueError(f"level {level} is {len(payload)} bytes, not a multiple of {array.layers} layers")
    compressor = zstandard.ZstdCompressor(level=zstd_level, threads=-1)
    compressed = [compressor.compress(payload) for payload in array.levels]
    kvd = with_writer_metadata(array.kvd)
    level_count = len(array.levels)
    dfd_offset = KTX2_HEADER_BYTES + level_count * KTX2_LEVEL_INDEX_ENTRY_BYTES
    kvd_offset = _align(dfd_offset + len(array.dfd), 4)
    data_start = _align(kvd_offset + len(kvd), 4)
    cursor = data_start
    offsets = [0] * level_count
    for level in reversed(range(level_count)):
        offsets[level] = cursor
        cursor += len(compressed[level])
    header = _HEADER.pack(
        KTX2_IDENTIFIER,
        array.vk_format,
        array.type_size,
        array.width,
        array.height,
        0,
        array.layers,
        1,
        level_count,
        SUPERCOMPRESSION_ZSTD,
        dfd_offset,
        len(array.dfd),
        kvd_offset,
        len(kvd),
        0,
        0,
    )
    index = b"".join(
        _LEVEL_INDEX.pack(offsets[level], len(compressed[level]), len(array.levels[level]))
        for level in range(level_count)
    )
    out = bytearray(header + index)
    out += array.dfd
    out += b"\x00" * (kvd_offset - len(out))
    out += kvd
    out += b"\x00" * (data_start - len(out))
    for level in reversed(range(level_count)):
        out += compressed[level]
    return bytes(out)


def supercompress_ktx2_file(path: Path, zstd_level: int = DEFAULT_ZSTD_LEVEL) -> int:
    """Rewrite an uncompressed KTX2 array file in place with Zstd supercompression.

    Used by the baker so future pages are written compressed too. The file is replaced atomically.

    Args:
        path: KTX2 file to rewrite.
        zstd_level: Zstandard compression level.

    Returns:
        The size of the rewritten file.

    Raises:
        ValueError: If the file cannot be repacked (see `parse_ktx2_array`).
        OSError: If the file cannot be read or replaced.

    """
    started = time.perf_counter()
    array = parse_ktx2_array(path.read_bytes())
    payload = encode_zstd_ktx2(array, zstd_level)
    _write_atomic(path, payload)
    telemetry.log(
        logging.INFO,
        "foliage.ktx2_supercompressed",
        file=path.name,
        layers=array.layers,
        zstd_level=zstd_level,
        bytes=len(payload),
        seconds=round(time.perf_counter() - started, 2),
    )
    return len(payload)


def _write_atomic(path: Path, data: bytes) -> None:
    """Write `data` to `path` through a temporary sibling file and `os.replace`.

    Args:
        path: Destination file; its parent folder is created when missing.
        data: Bytes to write.

    Raises:
        OSError: If the file cannot be written or replaced.

    """
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_bytes(data)
    os.replace(temp, path)


def build_plan(index: Mapping[str, Any], layers_per_page: int | None = None) -> RepackPlan:
    """Compute the species and page remap for a Zstd layout.

    Species keep their global index. They are ordered by their current page and layer base, then packed into new
    pages of `layers_per_page` layers, `layers_per_page // layersPerSpecies` species per page.

    Args:
        index: Parsed `foliage/index.json` of the uncompressed bake.
        layers_per_page: Layers per new page; None uses `layersPerSpecies` (one species per page). Must be a positive
            multiple of `layersPerSpecies`.

    Returns:
        The remap plan.

    Raises:
        ValueError: If `layers_per_page` is not a multiple of `layersPerSpecies`, a species view count does not match
            `layersPerSpecies`, or a species points outside its page.

    """
    layers_per_species = int(index["layersPerSpecies"])
    if layers_per_species < 1:
        raise ValueError("layersPerSpecies must be positive")
    per_page = layers_per_species if layers_per_page is None else int(layers_per_page)
    if per_page < layers_per_species or per_page % layers_per_species != 0:
        raise ValueError(
            f"layers_per_page {per_page} must be a positive multiple of layersPerSpecies {layers_per_species}"
        )
    old_pages: dict[int, Mapping[str, Any]] = {int(entry["index"]): entry for entry in index["pages"]}
    ordered: list[tuple[int, int, int]] = []
    for raw in index["species"]:
        views = int(raw["viewsPerSide"])
        if views * views != layers_per_species:
            raise ValueError(f"species {raw['index']} has {views * views} layers, expected {layers_per_species}")
        page = int(raw["page"])
        base = int(raw["layerBase"])
        if page not in old_pages:
            raise ValueError(f"species {raw['index']} points at page {page}, which is not in index.json")
        if base < 0 or base + layers_per_species > int(old_pages[page]["layers"]):
            raise ValueError(f"species {raw['index']} at layer {base} overflows page {page}")
        ordered.append((page, base, int(raw["index"])))
    ordered.sort()
    species_per_page = per_page // layers_per_species
    moves = tuple(
        SpeciesMove(
            index=species_index,
            old_page=page,
            old_layer_base=base,
            new_page=position // species_per_page,
            new_layer_base=(position % species_per_page) * layers_per_species,
        )
        for position, (page, base, species_index) in enumerate(ordered)
    )
    page_count = (len(moves) + species_per_page - 1) // species_per_page
    grouped: list[list[SpeciesMove]] = [[] for _ in range(page_count)]
    for move in moves:
        grouped[move.new_page].append(move)
    return RepackPlan(
        layers_per_species=layers_per_species,
        layers_per_page=per_page,
        moves=moves,
        new_pages=tuple(tuple(members) for members in grouped),
        old_pages=old_pages,
    )


class _ArrayCache:
    """Reads uncompressed page files on demand and keeps the last few parsed arrays.

    New pages are produced in old-page order, so a small cache avoids reading each old page once per species.
    """

    def __init__(self, source_dir: Path, plan: RepackPlan, capacity: int = 4) -> None:
        """Create an empty cache.

        Args:
            source_dir: Foliage directory that holds the old `pages/` files (the paths in the index are relative to it).
            plan: Repack plan, used for the expected layer counts and file names.
            capacity: Number of parsed arrays kept at once.

        """
        self._source_dir = source_dir
        self._plan = plan
        self._capacity = capacity
        self._entries: OrderedDict[tuple[int, str], Ktx2Array] = OrderedDict()

    def get(self, page: int, kind: str) -> Ktx2Array:
        """Return the parsed old page `page` of `kind` (`albedo` or `surface`).

        Args:
            page: Old page index.
            kind: `albedo` or `surface`.

        Returns:
            The parsed array.

        Raises:
            ValueError: If the file's layer count differs from `index.json`.
            OSError: If the file cannot be read.

        """
        key = (page, kind)
        if key in self._entries:
            self._entries.move_to_end(key)
            return self._entries[key]
        entry = self._plan.old_pages[page]
        path = self._source_dir / str(entry[kind])
        array = parse_ktx2_array(path.read_bytes())
        if array.layers != int(entry["layers"]):
            raise ValueError(f"{path.name} has {array.layers} layers, index.json says {entry['layers']}")
        self._entries[key] = array
        while len(self._entries) > self._capacity:
            self._entries.popitem(last=False)
        return array


def _page_array(
    cache: _ArrayCache,
    members: Sequence[SpeciesMove],
    kind: str,
    layers_per_species: int,
) -> Ktx2Array:
    """Assemble the uncompressed array of one new page from the species slices.

    Args:
        cache: Reader for the old pages.
        members: Species assigned to the new page, in layer order.
        kind: `albedo` or `surface`.
        layers_per_species: Layers copied per species.

    Returns:
        The new page as an uncompressed array (`layers` is `len(members) * layers_per_species`).

    Raises:
        ValueError: If the members do not share one format.

    """
    first = cache.get(members[0].old_page, kind)
    level_count = len(first.levels)
    parts: list[list[bytes]] = [[] for _ in range(level_count)]
    for move in members:
        source = cache.get(move.old_page, kind)
        if (source.width, source.height, source.vk_format, len(source.levels), source.dfd) != (
            first.width,
            first.height,
            first.vk_format,
            level_count,
            first.dfd,
        ):
            raise ValueError(f"page {move.old_page} has a different format from page {members[0].old_page}")
        for level in range(level_count):
            payload = source.levels[level]
            layer_bytes = len(payload) // source.layers
            start = move.old_layer_base * layer_bytes
            parts[level].append(payload[start : start + layers_per_species * layer_bytes])
    return Ktx2Array(
        vk_format=first.vk_format,
        type_size=first.type_size,
        width=first.width,
        height=first.height,
        layers=len(members) * layers_per_species,
        levels=tuple(b"".join(chunks) for chunks in parts),
        dfd=first.dfd,
        kvd=first.kvd,
    )


def remap_tile(tile: FoliageTile, moves: Mapping[int, SpeciesMove], layers_per_species: int) -> bytes:
    """Rewrite one `WTI1` tile for the Zstd page layout.

    The species table gets the new `page` and `layerBase` of each species, and the draw groups are rebuilt as runs of
    instances that share a page. Instances, positions and the species table order are unchanged.

    Args:
        tile: Decoded tile.
        moves: New placement of every species, keyed by global species index.
        layers_per_species: Layers per species (checked against the species table to catch a mismatched bake).

    Returns:
        The re-encoded tile.

    Raises:
        ValueError: If a tile species or instance is missing from the index.

    """
    species = []
    for entry in tile.species:
        move = moves.get(entry.global_species)
        if move is None:
            raise ValueError(f"tile {tile.tile_wx}_{tile.tile_wy} uses species {entry.global_species}, not in index.json")
        if entry.views_per_side * entry.views_per_side != layers_per_species:
            raise ValueError(f"tile species {entry.global_species} has a view count that does not match the index")
        species.append(replace(entry, page=move.new_page, layer_base=move.new_layer_base))
    page_of = {entry.global_species: entry.page for entry in species}
    groups: list[TileDrawGroup] = []
    for position, instance in enumerate(tile.instances):
        page = page_of.get(instance.species)
        if page is None:
            raise ValueError(f"tile {tile.tile_wx}_{tile.tile_wy} instance {position} has no species table entry")
        if groups and groups[-1].page == page:
            groups[-1] = replace(groups[-1], instance_count=groups[-1].instance_count + 1)
        else:
            groups.append(TileDrawGroup(page=page, first_instance=position, instance_count=1))
    payload = build_wti_tile(replace(tile, species=tuple(species), groups=tuple(groups)))
    parse_wti_tile(payload)
    return payload


def _new_index(
    index: Mapping[str, Any],
    plan: RepackPlan,
    page_entries: list[dict[str, Any]],
    tiles: list[dict[str, Any]],
) -> dict[str, Any]:
    """Build the Zstd `index.json` payload from the old one.

    Args:
        index: Parsed old index.
        plan: Repack plan.
        page_entries: Entries for every new page (paths, layers, real sizes).
        tiles: Tile entries with their new byte sizes.

    Returns:
        The new index, with a fresh `importedAtMs` so cached page URLs are refreshed.

    """
    moves = {move.index: move for move in plan.moves}
    species = []
    for raw in index["species"]:
        move = moves[int(raw["index"])]
        species.append({**raw, "page": move.new_page, "layerBase": move.new_layer_base})
    updated: dict[str, Any] = dict(index)
    updated["maxLayers"] = plan.layers_per_page
    updated["importedAtMs"] = int(time.time() * 1000)
    updated["supercompression"] = SUPERCOMPRESSION_MARKER
    updated["pages"] = page_entries
    updated["species"] = species
    updated["tiles"] = tiles
    return updated


def _page_entry(page: int, layers: int, albedo_bytes: int, surface_bytes: int) -> dict[str, Any]:
    """Describe one new page for `index.json`.

    Args:
        page: New page index.
        layers: Layers in the page.
        albedo_bytes: Size of the albedo file.
        surface_bytes: Size of the surface file.

    Returns:
        The page entry.

    """
    return {
        "index": page,
        "layers": layers,
        "albedo": f"{PAGES_Z_DIR}/{page:04d}_albedo.ktx2",
        "surface": f"{PAGES_Z_DIR}/{page:04d}_surface.ktx2",
        "albedoBytes": albedo_bytes,
        "surfaceBytes": surface_bytes,
    }


def run_foliage_repack(
    tiles_dir: Path,
    *,
    output_dir: Path | None = None,
    layers_per_page: int | None = None,
    zstd_level: int = DEFAULT_ZSTD_LEVEL,
    pages: Sequence[int] | None = None,
    dry_run: bool = False,
) -> RepackStats:
    """Repack the foliage atlas pages to Zstd and remap the index and the tiles.

    A full run (no `pages`) writes `pages-z/`, the remapped tiles and `index.json`. Writing in place backs up
    `index.json` (to `index.pre-repack.json`) and the original tiles (to `pre-repack-tiles/`) first and restores the
    tiles if the later writes fail. A run with `pages` writes only the new pages that come from those old pages and
    leaves the index and the tiles alone, so it is a safe test. `dry_run` compresses everything and reports the sizes,
    but writes nothing.

    Args:
        tiles_dir: Root tile directory (`TILES_DIR`); the atlas is in `foliage/` below it.
        output_dir: Foliage directory to write to; None writes in place.
        layers_per_page: Layers per new page; None means one species per page.
        zstd_level: Zstandard compression level (1 to 22).
        pages: Old page indices to repack (a subset run); None repacks everything.
        dry_run: Compress and report without writing.

    Returns:
        The run summary.

    Raises:
        ValueError: If the index is missing, already repacked, not parseable, a page is not repackable, or the
            arguments are invalid.
        OSError: If a file cannot be read or written.

    """
    source = tiles_dir / "foliage"
    out = source if output_dir is None else output_dir
    in_place = out.resolve() == source.resolve()
    index_path = source / INDEX_NAME
    if not index_path.is_file():
        raise ValueError(f"no foliage index at {index_path}")
    index_bytes = index_path.read_bytes()
    index = json.loads(index_bytes.decode("utf-8"))
    if index.get("supercompression") == SUPERCOMPRESSION_MARKER:
        raise ValueError("foliage/index.json is already Zstd-repacked; nothing to do")
    plan = build_plan(index, layers_per_page)
    selected = None if pages is None else set(int(page) for page in pages)
    if selected is not None:
        unknown = sorted(page for page in selected if page not in plan.old_pages)
        if unknown:
            raise ValueError(f"pages {unknown} are not in index.json")
    full = selected is None
    new_indices = [
        page
        for page, members in enumerate(plan.new_pages)
        if selected is None or any(move.old_page in selected for move in members)
    ]
    started = time.perf_counter()
    with telemetry.step(
        "import.foliage.repack",
        species=len(plan.moves),
        new_pages=len(plan.new_pages),
        selected_pages=len(new_indices),
        layers_per_page=plan.layers_per_page,
        zstd_level=zstd_level,
        dry_run=dry_run,
        full=full,
    ) as span:
        cache = _ArrayCache(source, plan)
        page_entries: dict[int, dict[str, Any]] = {}
        old_pages_read: set[int] = set()
        new_bytes = 0
        for page in new_indices:
            members = plan.new_pages[page]
            page_started = time.perf_counter()
            encoded: dict[str, bytes] = {}
            raw_sizes: dict[str, int] = {}
            for kind in ("albedo", "surface"):
                array = _page_array(cache, members, kind, plan.layers_per_species)
                raw_sizes[kind] = sum(len(level) for level in array.levels)
                encoded[kind] = encode_zstd_ktx2(array, zstd_level)
            for move in members:
                old_pages_read.add(move.old_page)
            if not dry_run:
                for kind, payload in encoded.items():
                    _write_atomic(out / PAGES_Z_DIR / f"{page:04d}_{kind}.ktx2", payload)
            page_bytes = len(encoded["albedo"]) + len(encoded["surface"])
            new_bytes += page_bytes
            page_entries[page] = _page_entry(
                page,
                len(members) * plan.layers_per_species,
                len(encoded["albedo"]),
                len(encoded["surface"]),
            )
            telemetry.log(
                logging.INFO,
                "foliage.repack_page",
                page=page,
                pages=len(plan.new_pages),
                species=len(members),
                raw_bytes=raw_sizes["albedo"] + raw_sizes["surface"],
                zstd_bytes=page_bytes,
                seconds=round(time.perf_counter() - page_started, 2),
            )
            print(
                f"page {page}: {len(members)} species, "
                f"{(raw_sizes['albedo'] + raw_sizes['surface']) / 1_048_576:.1f} MB raw -> "
                f"{page_bytes / 1_048_576:.2f} MB zstd",
                flush=True,
            )
        old_bytes = 0
        for old_page in old_pages_read:
            entry = plan.old_pages[old_page]
            old_bytes += (source / str(entry["albedo"])).stat().st_size + (source / str(entry["surface"])).stat().st_size
        index_written = False
        if full:
            index_written = _write_index_and_tiles(
                index=index,
                index_bytes=index_bytes,
                plan=plan,
                page_entries=[page_entries[page] for page in sorted(page_entries)],
                source=source,
                out=out,
                in_place=in_place,
                layers_per_species=plan.layers_per_species,
                dry_run=dry_run,
            )
        span.set_attribute("new_bytes", new_bytes)
        span.set_attribute("old_bytes", old_bytes)
    telemetry.log(
        logging.INFO,
        "foliage.repack_done",
        pages=len(new_indices),
        species=len(plan.moves),
        old_bytes=old_bytes,
        new_bytes=new_bytes,
        index_written=index_written,
        dry_run=dry_run,
        seconds=round(time.perf_counter() - started, 2),
    )
    print(
        f"repack {'(dry run) ' if dry_run else ''}: {old_bytes / 1_048_576:.1f} MB uncompressed -> "
        f"{new_bytes / 1_048_576:.1f} MB zstd over {len(new_indices)} page(s); index written: {index_written}",
        flush=True,
    )
    return RepackStats(
        output_dir=out,
        dry_run=dry_run,
        index_written=index_written,
        species=len(plan.moves),
        pages_written=0 if dry_run else len(new_indices),
        old_bytes=old_bytes,
        new_bytes=new_bytes,
    )


def _write_index_and_tiles(
    *,
    index: Mapping[str, Any],
    index_bytes: bytes,
    plan: RepackPlan,
    page_entries: list[dict[str, Any]],
    source: Path,
    out: Path,
    in_place: bool,
    layers_per_species: int,
    dry_run: bool,
) -> bool:
    """Remap every tile and the index, then write them (the index last).

    Tiles are rewritten first; if a later write fails, the tiles already replaced are restored from the backup. The
    index is the commit point, so it is written after the tiles.

    Args:
        index: Parsed old index.
        index_bytes: Raw old index bytes (kept as the backup).
        plan: Repack plan.
        page_entries: Entries of the new pages, in page order.
        source: Source foliage directory.
        out: Output foliage directory.
        in_place: True when `out` is `source`.
        layers_per_species: Layers per species.
        dry_run: Validate only; write nothing.

    Returns:
        True when the index and tiles were written (False on a dry run).

    Raises:
        ValueError: If a tile does not match the index.
        OSError: If a file cannot be written; the tiles are restored first when written in place.

    """
    moves = {move.index: move for move in plan.moves}
    payloads: list[tuple[dict[str, Any], bytes]] = []
    for entry in index["tiles"]:
        tile = parse_wti_tile((source / str(entry["file"])).read_bytes())
        payload = remap_tile(tile, moves, layers_per_species)
        payloads.append((entry, payload))
    new_tiles = [{**entry, "bytes": len(payload)} for entry, payload in payloads]
    new_index = _new_index(index, plan, page_entries, new_tiles)
    new_index_bytes = json.dumps(new_index, separators=(",", ":")).encode("utf-8")
    if dry_run:
        return False
    out.mkdir(parents=True, exist_ok=True)
    _write_atomic(out / INDEX_BACKUP_NAME, index_bytes)
    backup_dir = source / TILE_BACKUP_DIR
    if in_place:
        backup_dir.mkdir(parents=True, exist_ok=True)
        for entry, _ in payloads:
            shutil.copy2(source / str(entry["file"]), backup_dir / str(entry["file"]))
    written: list[str] = []
    try:
        for entry, payload in payloads:
            _write_atomic(out / str(entry["file"]), payload)
            written.append(str(entry["file"]))
        _write_atomic(out / INDEX_NAME, new_index_bytes)
    except BaseException as exc:
        telemetry.log(
            logging.ERROR,
            "foliage.repack_write_failed",
            error_type=type(exc).__name__,
            error_message=str(exc),
            restored_tiles=len(written) if in_place else 0,
        )
        if in_place:
            for name in written:
                shutil.copy2(backup_dir / name, source / name)
        raise
    return True


def parse_page_list(text: str) -> tuple[int, ...]:
    """Parse a comma-separated list of page indices such as `0,1`.

    Args:
        text: The raw command-line value.

    Returns:
        The page indices in the order given.

    Raises:
        ValueError: If an item is not a non-negative integer, or the list is empty.

    """
    items = [item.strip() for item in text.split(",") if item.strip()]
    if not items:
        raise ValueError("the page list is empty")
    pages = []
    for item in items:
        if not item.isdigit():
            raise ValueError(f"'{item}' is not a page index")
        pages.append(int(item))
    return tuple(pages)
