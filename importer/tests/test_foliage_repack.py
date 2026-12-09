"""Unit tests for the lossless Zstd repack of the foliage KTX2 pages.

The source pages are synthetic: a tiny uncompressed 2D-array KTX2 built here from the spec layout, with fake 16-byte
blocks that differ per layer. The decoder used to check the output is independent of the writer under test.
"""

from __future__ import annotations

import json
import random
import struct
from pathlib import Path

import pytest
import zstandard
from wowmap_import.foliage import (
    FoliageTile,
    TileDrawGroup,
    TileSpecies,
    TreeInstance,
    build_wti_tile,
    parse_wti_tile,
)
from wowmap_import.foliage_repack import (
    INDEX_BACKUP_NAME,
    build_plan,
    encode_kvd,
    encode_zstd_ktx2,
    parse_ktx2_array,
    parse_kvd,
    parse_page_list,
    run_foliage_repack,
    supercompress_ktx2_file,
)

IDENTIFIER = b"\xabKTX 20\xbb\r\n\x1a\n"
BLOCK_BYTES = 16
VK_UNDEFINED = 0
LAYERS_PER_SPECIES = 4


def _dfd() -> bytes:
    """Return a DFD-shaped blob: a total size word followed by a 24-byte basic block (values are opaque here).

    Returns:
        28 bytes; the first word is the total length.

    """
    body = bytes(range(24))
    return struct.pack("<I", 28) + body


def _kvd_source() -> bytes:
    """Return key/value data with an old `KTXwriter` and an unrelated entry.

    Returns:
        Encoded key/value data.

    """
    return encode_kvd([(b"KTXwriter", b"old-writer\x00"), (b"KTXswizzle", b"rgba\x00")])


def _layer_bytes(seed: int, count: int) -> bytes:
    """Return `count` pseudo-random bytes for one layer, reproducible from `seed`.

    Args:
        seed: Seed that identifies the layer.
        count: Number of bytes.

    Returns:
        The bytes.

    """
    return random.Random(seed).randbytes(count)


def build_uncompressed_array(
    *,
    layers: int,
    width: int,
    height: int,
    mip_levels: int,
    seed: int,
    faces: int = 1,
    depth: int = 0,
) -> tuple[bytes, list[bytes]]:
    """Build an uncompressed 2D-array KTX2 file and return it with its per-level payloads.

    Args:
        layers: Array layer count.
        width: Base width in texels (multiple of 4).
        height: Base height in texels (multiple of 4).
        mip_levels: Number of stored levels.
        seed: Seed for the fake block data.
        faces: Face count written to the header.
        depth: Depth written to the header.

    Returns:
        `(file_bytes, levels)` where `levels[i]` is the uncompressed payload of level `i` (base first).

    """
    levels: list[bytes] = []
    for level in range(mip_levels):
        w = max(4, width >> level)
        h = max(4, height >> level)
        per_layer = (w // 4) * (h // 4) * BLOCK_BYTES
        payload = b"".join(_layer_bytes(seed * 1000 + level * 100 + layer, per_layer) for layer in range(layers))
        levels.append(payload)
    dfd = _dfd()
    kvd = _kvd_source()
    header_end = 80 + 24 * mip_levels
    dfd_offset = header_end
    kvd_offset = dfd_offset + len(dfd)
    data_start = kvd_offset + len(kvd)
    data_start += (-data_start) % 4
    offsets = [0] * mip_levels
    cursor = data_start
    for level in reversed(range(mip_levels)):
        offsets[level] = cursor
        cursor += len(levels[level])
    header = struct.pack(
        "<12s13I2Q",
        IDENTIFIER,
        VK_UNDEFINED,
        1,
        width,
        height,
        depth,
        layers,
        faces,
        mip_levels,
        0,
        dfd_offset,
        len(dfd),
        kvd_offset,
        len(kvd),
        0,
        0,
    )
    index = b"".join(struct.pack("<3Q", offsets[i], len(levels[i]), len(levels[i])) for i in range(mip_levels))
    body = bytearray(header + index + dfd + kvd)
    body += b"\x00" * (data_start - len(body))
    for level in reversed(range(mip_levels)):
        body += levels[level]
    return bytes(body), levels


def decode_zstd_array(data: bytes) -> dict[str, object]:
    """Decode a Zstd KTX2 array with an independent reader (header, level index, DFD, KVD, Zstd levels).

    Args:
        data: Complete KTX2 file.

    Returns:
        A dict with the header fields, the per-level index entries, the decompressed levels (base first) and the
        byte offsets used.

    """
    fields = struct.unpack_from("<12s13I2Q", data, 0)
    level_count = fields[8]
    levels_info = []
    decompressor = zstandard.ZstdDecompressor()
    levels = []
    for level in range(level_count):
        offset, byte_length, uncompressed = struct.unpack_from("<3Q", data, 80 + 24 * level)
        levels_info.append((offset, byte_length, uncompressed))
        levels.append(decompressor.decompress(data[offset : offset + byte_length], max_output_size=uncompressed))
    dfd_offset, dfd_length = fields[10], fields[11]
    kvd_offset, kvd_length = fields[12], fields[13]
    return {
        "vk_format": fields[1],
        "type_size": fields[2],
        "width": fields[3],
        "height": fields[4],
        "depth": fields[5],
        "layers": fields[6],
        "faces": fields[7],
        "levels_count": level_count,
        "scheme": fields[9],
        "dfd": data[dfd_offset : dfd_offset + dfd_length],
        "kvd": data[kvd_offset : kvd_offset + kvd_length],
        "level_info": levels_info,
        "levels": levels,
    }


def _species_entry(index: int, page: int, layer_base: int, fdid: int) -> dict[str, object]:
    """Return a minimal species record as written to `index.json`.

    Args:
        index: Global species index.
        page: Current page.
        layer_base: Current layer base.
        fdid: FileDataID (cosmetic).

    Returns:
        The species dict.

    """
    return {
        "index": index,
        "hash": 1000 + index,
        "fdid": fdid,
        "path": f"world/test/{index}.m2",
        "page": page,
        "layerBase": layer_base,
        "viewsPerSide": 2,
        "tileSize": 128,
        "triangles": 10,
        "extentYards": 5.0,
        "textureFdids": [],
    }


@pytest.fixture
def bake(tmp_path: Path) -> dict[str, object]:
    """Create a synthetic uncompressed foliage bake under `tmp_path/foliage`.

    Layout: old page 0 has 8 layers (species 0 at layer 0, species 1 at layer 4); old page 1 has 4 layers (species 2
    at layer 0). Two tiles reference the species: tile 1_2 uses all three, tile 3_4 only species 1 and 2.

    Args:
        tmp_path: Pytest temporary folder.

    Returns:
        Paths and the original payloads needed by the tests.

    """
    tiles_dir = tmp_path / "tiles"
    foliage = tiles_dir / "foliage"
    (foliage / "pages").mkdir(parents=True)
    page0_albedo, page0_albedo_levels = build_uncompressed_array(layers=8, width=8, height=8, mip_levels=2, seed=1)
    page0_surface, _ = build_uncompressed_array(layers=8, width=8, height=8, mip_levels=2, seed=2)
    page1_albedo, page1_albedo_levels = build_uncompressed_array(layers=4, width=8, height=8, mip_levels=2, seed=3)
    page1_surface, _ = build_uncompressed_array(layers=4, width=8, height=8, mip_levels=2, seed=4)
    (foliage / "pages" / "0000_albedo.ktx2").write_bytes(page0_albedo)
    (foliage / "pages" / "0000_surface.ktx2").write_bytes(page0_surface)
    (foliage / "pages" / "0001_albedo.ktx2").write_bytes(page1_albedo)
    (foliage / "pages" / "0001_surface.ktx2").write_bytes(page1_surface)

    species = [
        _species_entry(0, 0, 0, 100),
        _species_entry(1, 0, 4, 101),
        _species_entry(2, 1, 0, 102),
    ]
    tile_a = _tile(1, 2, [(0, 0), (0, 1), (1, 1), (2, 1)], species_entries=[0, 1, 2])
    tile_b = _tile(3, 4, [(1, 0), (2, 0)], species_entries=[1, 2])
    (foliage / "1_2.wti").write_bytes(tile_a)
    (foliage / "3_4.wti").write_bytes(tile_b)
    index = {
        "version": 1,
        "partial": False,
        "atlasBaked": True,
        "hasMeshes": False,
        "viewsPerSide": 2,
        "tileSize": 128,
        "layersPerSpecies": LAYERS_PER_SPECIES,
        "maxLayers": 8,
        "importedAtMs": 1_000,
        "pages": [
            {
                "index": 0,
                "layers": 8,
                "albedo": "pages/0000_albedo.ktx2",
                "surface": "pages/0000_surface.ktx2",
                "albedoBytes": len(page0_albedo),
                "surfaceBytes": len(page0_surface),
            },
            {
                "index": 1,
                "layers": 4,
                "albedo": "pages/0001_albedo.ktx2",
                "surface": "pages/0001_surface.ktx2",
                "albedoBytes": len(page1_albedo),
                "surfaceBytes": len(page1_surface),
            },
        ],
        "species": species,
        "tiles": [
            {"wx": 1, "wy": 2, "file": "1_2.wti", "instances": 4, "bytes": len(tile_a)},
            {"wx": 3, "wy": 4, "file": "3_4.wti", "instances": 2, "bytes": len(tile_b)},
        ],
    }
    index_bytes = json.dumps(index, separators=(",", ":")).encode("utf-8")
    (foliage / "index.json").write_bytes(index_bytes)
    return {
        "tiles_dir": tiles_dir,
        "foliage": foliage,
        "index_bytes": index_bytes,
        "page0_albedo_levels": page0_albedo_levels,
        "page1_albedo_levels": page1_albedo_levels,
        "page0_albedo": page0_albedo,
        "page1_albedo": page1_albedo,
        "tile_a": tile_a,
        "tile_b": tile_b,
    }


def _tile(wx: int, wy: int, instances: list[tuple[int, int]], *, species_entries: list[int]) -> bytes:
    """Encode a `WTI1` tile with the given species table and instances.

    Args:
        wx: Tile column.
        wy: Tile row.
        instances: `(species, seed)` per instance; draw groups are derived from the species pages below.
        species_entries: Global species indices in the species table.

    Returns:
        The encoded tile.

    """
    page_of = {0: 0, 1: 0, 2: 1}
    table = tuple(
        TileSpecies(
            species_hash=1000 + item,
            global_species=item,
            page=page_of[item],
            layer_base=0 if item != 1 else 4,
            views_per_side=2,
            tile_size_log2=7,
        )
        for item in species_entries
    )
    tree = tuple(
        TreeInstance(rtc_x=float(k), rtc_y=0.0, rtc_z=0.0, yaw=0, species=species, scale=1.0, seed=seed)
        for k, (species, seed) in enumerate(instances)
    )
    groups: list[TileDrawGroup] = []
    for position, (species, _) in enumerate(instances):
        page = page_of[species]
        if groups and groups[-1].page == page:
            groups[-1] = TileDrawGroup(page=page, first_instance=groups[-1].first_instance, instance_count=groups[-1].instance_count + 1)
        else:
            groups.append(TileDrawGroup(page=page, first_instance=position, instance_count=1))
    tile = FoliageTile(
        tile_wx=wx,
        tile_wy=wy,
        center=(0.0, 0.0, 0.0),
        species=table,
        instances=tree,
        groups=tuple(groups),
    )
    return build_wti_tile(tile)


def test_parse_reads_back_an_uncompressed_array() -> None:
    """A synthetic uncompressed file parses into the same dimensions and level payloads."""
    data, levels = build_uncompressed_array(layers=4, width=8, height=8, mip_levels=2, seed=7)

    array = parse_ktx2_array(data)

    assert (array.width, array.height, array.layers) == (8, 8, 4)
    assert array.levels == tuple(levels)
    assert array.dfd == _dfd()


def test_layer_slices_are_exact_and_zstd_levels_decode_to_them(tmp_path: Path) -> None:
    """Repacked layers are byte-identical to the source layer slices, level by level."""
    data, levels = build_uncompressed_array(layers=4, width=8, height=8, mip_levels=2, seed=9)
    array = parse_ktx2_array(data)
    payload = encode_zstd_ktx2(array, zstd_level=3)
    decoded = decode_zstd_array(payload)

    assert decoded["levels"] == list(levels)
    assert decoded["scheme"] == 2
    assert decoded["layers"] == 4
    assert decoded["faces"] == 1
    assert decoded["depth"] == 0
    assert decoded["vk_format"] == VK_UNDEFINED
    assert decoded["dfd"] == _dfd()
    level_info = decoded["level_info"]
    assert isinstance(level_info, list)
    for level, (_, _, uncompressed) in enumerate(level_info):
        assert uncompressed == len(levels[level])
    assert level_info[1][0] < level_info[0][0], "level 1 (smallest) must be stored first"


def test_zstd_file_keeps_kvd_and_sets_writer_metadata() -> None:
    """The KVD keeps unrelated entries and `KTXwriter` names this tool."""
    array = parse_ktx2_array(build_uncompressed_array(layers=2, width=4, height=4, mip_levels=1, seed=3)[0])
    decoded = decode_zstd_array(encode_zstd_ktx2(array, zstd_level=3))
    entries = dict(parse_kvd(decoded["kvd"]))  # type: ignore[arg-type]

    assert entries[b"KTXwriter"] == b"wowmap-import foliage-repack\x00"
    assert entries[b"KTXswizzle"] == b"rgba\x00"


def test_supercompress_file_rewrites_in_place(tmp_path: Path) -> None:
    """`supercompress_ktx2_file` replaces an uncompressed file with a Zstd one that decodes to the same levels."""
    data, levels = build_uncompressed_array(layers=3, width=8, height=8, mip_levels=2, seed=5)
    path = tmp_path / "page.ktx2"
    path.write_bytes(data)

    size = supercompress_ktx2_file(path, 3)

    assert size == path.stat().st_size
    assert decode_zstd_array(path.read_bytes())["levels"] == list(levels)


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (lambda b: b[:40], "shorter"),
        (lambda b: b"\x00" * 12 + b[12:], "identifier"),
        (lambda b: _patch(b, 28, 2), "pixelDepth"),
        (lambda b: _patch(b, 36, 6), "faceCount"),
        (lambda b: _patch(b, 32, 0), "layerCount"),
        (lambda b: _patch(b, 44, 2), "supercompressionScheme 2"),
        (lambda b: _patch(b, 44, 1), "supercompressionScheme 1"),
    ],
)
def test_reject_paths_raise_clear_errors(mutate: object, message: str) -> None:
    """Files that are not repackable are rejected with a ValueError that names the problem.

    Args:
        mutate: Function that corrupts a valid file.
        message: Expected fragment of the error message.

    """
    data, _ = build_uncompressed_array(layers=4, width=8, height=8, mip_levels=2, seed=11)
    corrupted = mutate(data)  # type: ignore[operator]

    with pytest.raises(ValueError, match=message):
        parse_ktx2_array(corrupted)


def test_reject_truncated_level_data() -> None:
    """A file cut inside the level data is rejected, not read past its end."""
    data, _ = build_uncompressed_array(layers=4, width=8, height=8, mip_levels=2, seed=12)

    with pytest.raises(ValueError, match="runs past"):
        parse_ktx2_array(data[:-10])


def test_reject_an_already_zstd_array() -> None:
    """A Zstd file cannot be parsed again as an uncompressed source."""
    data, _ = build_uncompressed_array(layers=4, width=8, height=8, mip_levels=1, seed=13)
    zstd_data = encode_zstd_ktx2(parse_ktx2_array(data), 3)

    with pytest.raises(ValueError, match="supercompressionScheme 2"):
        parse_ktx2_array(zstd_data)


def _patch(data: bytes, offset: int, value: int) -> bytes:
    """Return `data` with the uint32 at `offset` replaced by `value`.

    Args:
        data: Source bytes.
        offset: Byte offset of the uint32.
        value: New value.

    Returns:
        The patched bytes.

    """
    patched = bytearray(data)
    struct.pack_into("<I", patched, offset, value)
    return bytes(patched)


def test_plan_packs_one_species_per_page_and_remaps_positions(bake: dict[str, object]) -> None:
    """The default plan gives every species its own page at layer 0, keeping the global order."""
    index = json.loads(bake["index_bytes"])  # type: ignore[arg-type]

    plan = build_plan(index)

    assert plan.layers_per_page == LAYERS_PER_SPECIES
    assert [(m.index, m.new_page, m.new_layer_base) for m in plan.moves] == [(0, 0, 0), (1, 1, 0), (2, 2, 0)]
    assert [(m.index, m.old_page, m.old_layer_base) for m in plan.moves] == [(0, 0, 0), (1, 0, 4), (2, 1, 0)]


def test_plan_rejects_a_page_size_that_is_not_a_species_multiple(bake: dict[str, object]) -> None:
    """`layers_per_page` must be a positive multiple of `layersPerSpecies`."""
    index = json.loads(bake["index_bytes"])  # type: ignore[arg-type]

    with pytest.raises(ValueError, match="multiple"):
        build_plan(index, layers_per_page=6)


def test_full_run_writes_zstd_pages_remaps_index_and_tiles(bake: dict[str, object]) -> None:
    """A full in-place run writes pages-z, backs up the index and remaps species, tiles and metadata."""
    tiles_dir = bake["tiles_dir"]
    foliage = bake["foliage"]
    old_page0 = bake["page0_albedo"]
    assert isinstance(tiles_dir, Path) and isinstance(foliage, Path)

    stats = run_foliage_repack(tiles_dir, zstd_level=3)

    assert stats.index_written is True
    assert stats.pages_written == 3
    assert (foliage / INDEX_BACKUP_NAME).read_bytes() == bake["index_bytes"]
    assert (foliage / "pages" / "0000_albedo.ktx2").read_bytes() == old_page0, "old pages must not be modified"

    # Species 0 (old page 0, layers 0-3) becomes new page 0, species 1 (old page 0, layers 4-7) new page 1,
    # and species 2 (old page 1, all 4 layers) new page 2.
    new_page0 = decode_zstd_array((foliage / "pages-z" / "0000_albedo.ktx2").read_bytes())
    new_page1 = decode_zstd_array((foliage / "pages-z" / "0001_albedo.ktx2").read_bytes())
    new_page2 = decode_zstd_array((foliage / "pages-z" / "0002_albedo.ktx2").read_bytes())
    src0 = bake["page0_albedo_levels"]
    src1 = bake["page1_albedo_levels"]
    assert isinstance(src0, list) and isinstance(src1, list)
    for level in range(2):
        layer_bytes = len(src0[level]) // 8  # 8 layers in old page 0
        assert new_page0["levels"][level] == src0[level][0 : 4 * layer_bytes]
        assert new_page1["levels"][level] == src0[level][4 * layer_bytes : 8 * layer_bytes]
        assert new_page2["levels"][level] == src1[level]
    assert new_page0["layers"] == 4 and new_page2["layers"] == 4

    new_index = json.loads((foliage / "index.json").read_text(encoding="utf-8"))
    assert new_index["supercompression"] == "zstd"
    assert new_index["maxLayers"] == LAYERS_PER_SPECIES
    assert new_index["importedAtMs"] != 1_000
    assert [p["albedo"] for p in new_index["pages"]] == [
        "pages-z/0000_albedo.ktx2",
        "pages-z/0001_albedo.ktx2",
        "pages-z/0002_albedo.ktx2",
    ]
    assert [p["layers"] for p in new_index["pages"]] == [4, 4, 4]
    remap = {s["index"]: (s["page"], s["layerBase"]) for s in new_index["species"]}
    assert remap == {0: (0, 0), 1: (1, 0), 2: (2, 0)}
    assert new_index["pages"][0]["albedoBytes"] == (foliage / "pages-z" / "0000_albedo.ktx2").stat().st_size


def test_full_run_remaps_tile_species_and_groups(bake: dict[str, object]) -> None:
    """Tile species tables and draw groups point at the new pages, and the tile byte sizes are updated."""
    foliage = bake["foliage"]
    tiles_dir = bake["tiles_dir"]
    assert isinstance(foliage, Path) and isinstance(tiles_dir, Path)

    run_foliage_repack(tiles_dir, zstd_level=3)

    tile = parse_wti_tile((foliage / "1_2.wti").read_bytes())
    table = {entry.global_species: (entry.page, entry.layer_base) for entry in tile.species}
    assert table == {0: (0, 0), 1: (1, 0), 2: (2, 0)}
    assert [(g.page, g.first_instance, g.instance_count) for g in tile.groups] == [
        (0, 0, 2),
        (1, 2, 1),
        (2, 3, 1),
    ]
    new_index = json.loads((foliage / "index.json").read_text(encoding="utf-8"))
    sizes = {t["file"]: t["bytes"] for t in new_index["tiles"]}
    assert sizes["1_2.wti"] == len((foliage / "1_2.wti").read_bytes())
    assert sizes["3_4.wti"] == len((foliage / "3_4.wti").read_bytes())


def test_subset_run_writes_only_selected_pages_and_leaves_index_alone(bake: dict[str, object]) -> None:
    """`pages` writes only the new pages that come from the selected old page and touches neither index nor tiles."""
    foliage = bake["foliage"]
    tiles_dir = bake["tiles_dir"]
    assert isinstance(foliage, Path) and isinstance(tiles_dir, Path)

    stats = run_foliage_repack(tiles_dir, pages=[1], zstd_level=3)

    assert stats.index_written is False
    assert sorted(p.name for p in (foliage / "pages-z").iterdir()) == ["0002_albedo.ktx2", "0002_surface.ktx2"]
    assert (foliage / "index.json").read_bytes() == bake["index_bytes"]
    assert not (foliage / INDEX_BACKUP_NAME).exists()


def test_dry_run_writes_nothing(bake: dict[str, object]) -> None:
    """A dry run reports sizes and leaves the folder exactly as it was."""
    foliage = bake["foliage"]
    tiles_dir = bake["tiles_dir"]
    assert isinstance(foliage, Path) and isinstance(tiles_dir, Path)
    before = sorted(p.name for p in foliage.iterdir())

    stats = run_foliage_repack(tiles_dir, dry_run=True, zstd_level=3)

    assert stats.dry_run is True
    assert stats.index_written is False
    assert sorted(p.name for p in foliage.iterdir()) == before
    assert (foliage / "index.json").read_bytes() == bake["index_bytes"]


def test_an_already_repacked_index_is_refused(bake: dict[str, object]) -> None:
    """Running the repack twice is a clear error, not a double compression."""
    tiles_dir = bake["tiles_dir"]
    assert isinstance(tiles_dir, Path)
    run_foliage_repack(tiles_dir, zstd_level=3)

    with pytest.raises(ValueError, match="already Zstd-repacked"):
        run_foliage_repack(tiles_dir, zstd_level=3)


def test_output_dir_leaves_the_source_untouched(bake: dict[str, object], tmp_path: Path) -> None:
    """With `output_dir` the source index, tiles and pages are not modified."""
    tiles_dir = bake["tiles_dir"]
    assert isinstance(tiles_dir, Path)
    out = tmp_path / "scratch"

    run_foliage_repack(tiles_dir, output_dir=out, zstd_level=3)

    assert (out / "pages-z" / "0002_albedo.ktx2").is_file()
    assert (out / "index.json").is_file()
    assert (tiles_dir / "foliage" / "index.json").read_bytes() == bake["index_bytes"]
    assert not (tiles_dir / "foliage" / "pages-z").exists()


def test_page_list_parsing() -> None:
    """`--pages` accepts `0,1` and rejects anything that is not a page index."""
    assert parse_page_list("0,1") == (0, 1)
    assert parse_page_list(" 3 ") == (3,)
    with pytest.raises(ValueError):
        parse_page_list("a,1")
    with pytest.raises(ValueError):
        parse_page_list(" , ")
