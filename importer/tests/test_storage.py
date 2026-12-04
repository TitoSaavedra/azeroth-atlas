"""End-to-end CASC resolution on a synthetic install: FileDataID -> root -> encoding -> index -> archive -> BLTE.

The install is built in a temporary folder with the same layout as a client's `Data` folder. Archive entries use both
layouts, so the test also covers the 30-byte header case inside the full chain.
"""

from pathlib import Path

import pytest
from builders import (
    RootBlock,
    archive_entry_with_header,
    blte_single,
    build_config,
    build_info,
    encoding_file,
    index_file,
    index_name,
    n_block,
    root_file,
)

from wowread.errors import FormatError, MissingFileError
from wowread.storage import CascStorage

BUILD_KEY = "abcd" + "ef" * 14
BUILD_VERSION = "1.60.1.71139"


def _key(value: int) -> bytes:
    return bytes([value]) * 16


CKEY_ROOT, EKEY_ROOT = _key(0x10), _key(0xA0)
CKEY_TEXTURE, EKEY_TEXTURE = _key(0x20), _key(0xA1)
CKEY_ENCODING, EKEY_ENCODING = _key(0x05), _key(0xA2)
TEXTURE_FDID = 42
INDEX_BUCKET = 0x00


def _install(wow_root: Path) -> None:
    data = wow_root / "Data"
    (data / "data").mkdir(parents=True)
    config_dir = data / "config" / BUILD_KEY[0:2] / BUILD_KEY[2:4]
    config_dir.mkdir(parents=True)

    (wow_root / ".build.info").write_text(
        build_info(
            ["Branch!STRING:0", "Build Key!HEX:16", "Version!STRING:0", "Product!STRING:0"],
            [["us", "1" * 32, "1.60.1.1", "wow"], ["us", BUILD_KEY, BUILD_VERSION, "wowf"]],
        ),
        encoding="utf-8",
    )
    (config_dir / BUILD_KEY).write_text(
        build_config({"root": CKEY_ROOT.hex(), "encoding": f"{CKEY_ENCODING.hex()} {EKEY_ENCODING.hex()}"}),
        encoding="utf-8",
    )

    encoding = encoding_file([[(CKEY_ROOT, [EKEY_ROOT]), (CKEY_TEXTURE, [EKEY_TEXTURE])]])
    root = root_file([RootBlock([(TEXTURE_FDID, CKEY_TEXTURE)])])

    archive = bytearray()
    entries = []
    # Encoding and texture use the 30-byte entry header; the root is a bare BLTE at its offset.
    for ekey, blob, with_header in (
        (EKEY_ENCODING, blte_single(n_block(encoding)), True),
        (EKEY_ROOT, blte_single(n_block(root)), False),
        (EKEY_TEXTURE, blte_single(n_block(b"texture-bytes")), True),
    ):
        entry = archive_entry_with_header(blob) if with_header else blob
        entries.append((ekey, 0, len(archive), len(entry)))
        archive += entry
    (data / "data" / "data.000").write_bytes(bytes(archive))
    (data / "data" / index_name(INDEX_BUCKET, 1)).write_bytes(index_file(INDEX_BUCKET, entries))


@pytest.fixture
def wow_root(tmp_path: Path) -> Path:
    root = tmp_path / "wow"
    root.mkdir()
    _install(root)
    return root


def test_a_fdid_resolves_through_root_and_encoding_to_its_bytes(wow_root: Path) -> None:
    with CascStorage(wow_root, "wowf") as storage:
        assert storage.read_fdid(TEXTURE_FDID) == b"texture-bytes"


def test_the_build_version_comes_from_the_selected_product_row(wow_root: Path) -> None:
    with CascStorage(wow_root, "wowf") as storage:
        assert storage.build == BUILD_VERSION


def test_locate_leaves_out_fdids_the_root_does_not_know(wow_root: Path) -> None:
    with CascStorage(wow_root, "wowf") as storage:
        assert storage.locate_fdids([TEXTURE_FDID, 777]) == {TEXTURE_FDID: EKEY_TEXTURE}


def test_an_unknown_fdid_is_a_missing_file_error(wow_root: Path) -> None:
    with CascStorage(wow_root, "wowf") as storage, pytest.raises(MissingFileError, match="FileDataID 777"):
        storage.read_fdid(777)


def test_a_product_that_is_not_installed_is_a_format_error(wow_root: Path) -> None:
    with pytest.raises(FormatError, match="product 'wowt' not found"):
        CascStorage(wow_root, "wowt")


def test_locate_local_fdids_skips_remote_variant_and_picks_indexed_variant(tmp_path: Path) -> None:
    root_dir = tmp_path / "wow_multi"
    data = root_dir / "Data"
    (data / "data").mkdir(parents=True)
    config_dir = data / "config" / BUILD_KEY[0:2] / BUILD_KEY[2:4]
    config_dir.mkdir(parents=True)

    (root_dir / ".build.info").write_text(
        build_info(
            ["Branch!STRING:0", "Build Key!HEX:16", "Version!STRING:0", "Product!STRING:0"],
            [["us", BUILD_KEY, BUILD_VERSION, "wowf"]],
        ),
        encoding="utf-8",
    )
    (config_dir / BUILD_KEY).write_text(
        build_config({"root": CKEY_ROOT.hex(), "encoding": f"{CKEY_ENCODING.hex()} {EKEY_ENCODING.hex()}"}),
        encoding="utf-8",
    )

    ckey_remote, ekey_remote = _key(0x30), _key(0xB0)
    ckey_local, ekey_local = _key(0x31), _key(0xB1)
    ckey_remote_only, ekey_remote_only = _key(0x32), _key(0xB2)
    blp_fdid = 100
    remote_only_fdid = 101

    encoding = encoding_file(
        [
            [
                (CKEY_ROOT, [EKEY_ROOT]),
                (ckey_remote, [ekey_remote]),
                (ckey_local, [ekey_local]),
                (ckey_remote_only, [ekey_remote_only]),
            ]
        ]
    )
    root = root_file(
        [
            RootBlock([(blp_fdid, ckey_remote), (remote_only_fdid, ckey_remote_only)], flags=0x12080001),
            RootBlock([(blp_fdid, ckey_local)], flags=0x12080000),
        ]
    )

    archive = bytearray()
    entries = []
    for ekey, blob in (
        (EKEY_ENCODING, blte_single(n_block(encoding))),
        (EKEY_ROOT, blte_single(n_block(root))),
        (ekey_local, blte_single(n_block(b"local-blp-bytes"))),
    ):
        entry = archive_entry_with_header(blob)
        entries.append((ekey, 0, len(archive), len(entry)))
        archive += entry
    (data / "data" / "data.000").write_bytes(bytes(archive))
    (data / "data" / index_name(INDEX_BUCKET, 1)).write_bytes(index_file(INDEX_BUCKET, entries))

    with CascStorage(root_dir, "wowf") as storage:
        # `locate_fdids` keeps the first matching block (remote); `locate_local_fdids` skips it and finds `ekey_local`.
        assert storage.locate_fdids([blp_fdid]) == {blp_fdid: ekey_remote}
        local = storage.locate_local_fdids([blp_fdid, remote_only_fdid, 999])
        assert local == {blp_fdid: ekey_local}
        assert storage.read_ekey(local[blp_fdid]) == b"local-blp-bytes"
        # Repeated call hits cache cleanly.
        assert storage.locate_local_fdids([blp_fdid]) == {blp_fdid: ekey_local}
