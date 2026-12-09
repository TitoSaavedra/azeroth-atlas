"""Unit tests for the `WTI1` foliage contract."""

from __future__ import annotations

import math
import struct

import pytest

from wowmap_import.foliage import (
    FoliageTile,
    TileDrawGroup,
    TileSpecies,
    TreeInstance,
    TREE_INSTANCE_BYTES,
    WTI_GROUP_BYTES,
    WTI_HEADER_BYTES,
    WTI_MAGIC,
    WTI_SPECIES_BYTES,
    WTI_VERSION,
    build_wti_tile,
    pack_species_entry,
    pack_tree_instance,
    parse_wti_tile,
    radians_to_yaw,
    species_hash,
    unpack_species_entry,
    unpack_tree_instance,
    yaw_to_radians,
)

SPECIES = (
    TileSpecies(
        species_hash=0xDEADBEEF,
        global_species=12,
        page=3,
        layer_base=192,
        views_per_side=8,
        tile_size_log2=7,
        flags=0,
    ),
    TileSpecies(
        species_hash=0x12345678,
        global_species=13,
        page=3,
        layer_base=256,
        views_per_side=12,
        tile_size_log2=8,
        flags=1,
    ),
)

INSTANCES = (
    TreeInstance(
        rtc_x=-12.5,
        rtc_y=33.25,
        rtc_z=4.0,
        yaw=12345,
        species=12,
        scale=1.25,
        seed=7,
        flags=0b0101,
        lod_bias=-3,
    ),
    TreeInstance(
        rtc_x=0.0,
        rtc_y=-0.5,
        rtc_z=-2.0,
        yaw=65535,
        species=13,
        scale=0.75,
        seed=65535,
        flags=0,
        lod_bias=4,
    ),
    TreeInstance(
        rtc_x=100.0,
        rtc_y=200.0,
        rtc_z=300.0,
        yaw=0,
        species=12,
        scale=2.0,
        seed=1,
        flags=8,
        lod_bias=0,
    ),
)

GROUPS = (
    TileDrawGroup(page=3, first_instance=0, instance_count=2),
    TileDrawGroup(page=3, first_instance=2, instance_count=1),
)


def test_documented_sizes() -> None:
    """The wire contract must keep the documented byte sizes."""
    tile = FoliageTile(
        tile_wx=0,
        tile_wy=0,
        center=(0.0, 0.0, 0.0),
        species=SPECIES,
        instances=INSTANCES,
        groups=GROUPS,
    )
    data = build_wti_tile(tile)
    assert TREE_INSTANCE_BYTES == 28
    assert WTI_HEADER_BYTES == 64
    assert WTI_SPECIES_BYTES == 16
    assert WTI_GROUP_BYTES == 12
    assert len(data) == 64 + len(SPECIES) * 16 + len(INSTANCES) * 28 + len(GROUPS) * 12


def test_instance_round_trip() -> None:
    """Every instance field survives the 28-byte round-trip."""
    for instance in INSTANCES:
        packed = pack_tree_instance(instance)
        assert len(packed) == TREE_INSTANCE_BYTES
        assert unpack_tree_instance(packed) == instance


def test_species_entry_round_trip() -> None:
    """Every species field survives the 16-byte round-trip."""
    for entry in SPECIES:
        packed = pack_species_entry(entry)
        assert len(packed) == WTI_SPECIES_BYTES
        assert unpack_species_entry(packed) == entry


def test_tile_round_trip() -> None:
    """A complete tile survives encode/decode, including a float64 centre."""
    tile = FoliageTile(
        tile_wx=-3,
        tile_wy=77,
        center=(123456.789012345, -98765.432101234, 345.678901234),
        species=SPECIES,
        instances=INSTANCES,
        groups=GROUPS,
    )
    data = build_wti_tile(tile)
    parsed = parse_wti_tile(data)
    assert parsed == tile


def test_header_layout_and_offsets() -> None:
    """The header offsets and counts match the documented contiguous layout."""
    tile = FoliageTile(
        tile_wx=4,
        tile_wy=5,
        center=(1.0, 2.0, 3.0),
        species=SPECIES,
        instances=INSTANCES,
        groups=GROUPS,
    )
    data = build_wti_tile(tile)
    (
        magic,
        version,
        header_bytes,
        tile_wx,
        tile_wy,
        species_count,
        group_count,
        instance_count,
        species_offset,
        instance_offset,
        group_offset,
        center_x,
        center_y,
        center_z,
        reserved,
    ) = struct.unpack_from("<4sHHhhHHIIII3dQ", data, 0)
    assert magic == WTI_MAGIC
    assert version == WTI_VERSION
    assert header_bytes == WTI_HEADER_BYTES
    assert (tile_wx, tile_wy) == (4, 5)
    assert (species_count, group_count, instance_count) == (2, 2, 3)
    assert species_offset == WTI_HEADER_BYTES
    assert instance_offset == species_offset + species_count * WTI_SPECIES_BYTES
    assert group_offset == instance_offset + instance_count * TREE_INSTANCE_BYTES
    assert (center_x, center_y, center_z) == (1.0, 2.0, 3.0)
    assert reserved == 0


def test_species_hash_is_stable_and_sensitive() -> None:
    """The species hash is deterministic and changes with the inputs."""
    first = species_hash(189927, "world/azeroth/tree.m2", 0, 1)
    assert first == species_hash(189927, "world/azeroth/tree.m2", 0, 1)
    assert first != species_hash(189927, "world/azeroth/tree.m2", 1, 1)
    assert first != species_hash(189928, "world/azeroth/tree.m2", 0, 1)
    assert first != 0


def test_yaw_round_trip() -> None:
    """Yaw conversion stays within one wire step."""
    for yaw in (0, 1, 12345, 32768, 65535):
        radians = yaw_to_radians(yaw)
        assert 0.0 <= radians < 2.0 * math.pi
        assert abs(radians_to_yaw(radians) - yaw) <= 1


def test_rejects_bad_magic() -> None:
    """A bad magic is rejected before any record is trusted."""
    data = bytearray(build_wti_tile(FoliageTile(0, 0, (0.0, 0.0, 0.0), SPECIES, INSTANCES, GROUPS)))
    data[0:4] = b"NOPE"
    with pytest.raises(ValueError, match="magic"):
        parse_wti_tile(data)


def test_rejects_unknown_version() -> None:
    """An unknown version is rejected."""
    data = bytearray(build_wti_tile(FoliageTile(0, 0, (0.0, 0.0, 0.0), SPECIES, INSTANCES, GROUPS)))
    struct.pack_into("<H", data, 4, WTI_VERSION + 1)
    with pytest.raises(ValueError, match="version"):
        parse_wti_tile(data)


def test_rejects_truncated_tile() -> None:
    """A truncated payload is rejected."""
    data = build_wti_tile(FoliageTile(0, 0, (0.0, 0.0, 0.0), SPECIES, INSTANCES, GROUPS))
    with pytest.raises(ValueError, match="length"):
        parse_wti_tile(data[:-1])


def test_rejects_group_outside_instances() -> None:
    """A group range cannot exceed the instance count."""
    tile = FoliageTile(
        tile_wx=0,
        tile_wy=0,
        center=(0.0, 0.0, 0.0),
        species=SPECIES,
        instances=INSTANCES,
        groups=(TileDrawGroup(page=0, first_instance=2, instance_count=2),),
    )
    with pytest.raises(ValueError, match="exceeds"):
        build_wti_tile(tile)


def test_rejects_invalid_instance_fields() -> None:
    """Out-of-range instance fields are rejected at pack time."""
    with pytest.raises(ValueError, match="reserved"):
        pack_tree_instance(
            TreeInstance(0.0, 0.0, 0.0, 0, 0, 1.0, 0, reserved=1)
        )
    with pytest.raises(ValueError, match="scale"):
        pack_tree_instance(TreeInstance(0.0, 0.0, 0.0, 0, 0, 0.0, 0))
    with pytest.raises(ValueError, match="yaw"):
        pack_tree_instance(TreeInstance(0.0, 0.0, 0.0, 65536, 0, 1.0, 0))


def test_negative_lod_bias() -> None:
    """The signed lod_bias is preserved as a negative value."""
    instance = TreeInstance(0.0, 0.0, 0.0, 0, 0, 1.0, 0, lod_bias=-128)
    assert unpack_tree_instance(pack_tree_instance(instance)).lod_bias == -128
