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
