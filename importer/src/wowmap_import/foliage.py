"""Foliage instance tiles and species contract (`WTI1`).

This module is the pure, MapLibre-free contract shared by the importer and the viewer:

- `TreeInstance`: 28-byte instance with float32 RTC coordinates relative to the tile centre.
- `WTI1`: 64-byte tile header, a species table (16 bytes per entry), instances, and draw groups (12 bytes).
- Species are deduplicated globally by FileDataID/path; each instance stores the global u16 species index.

The actual atlas bake lives in separate importer code (moderngl) and is intentionally not imported here, so this
module can be unit-tested in the normal importer test environment.
"""

from __future__ import annotations

import hashlib
import math
import struct
from dataclasses import dataclass

WTI_MAGIC = b"WTI1"
"""Four-byte magic header of a foliage instance tile."""

WTI_VERSION = 1
"""Current `WTI1` binary contract version."""

WTI_HEADER_BYTES = 64
"""Byte length of the `WTI1` header."""

TREE_INSTANCE_BYTES = 28
"""Byte length of one `TreeInstance` record."""

WTI_SPECIES_BYTES = 16
"""Byte length of one tile species-table entry."""

WTI_GROUP_BYTES = 12
"""Byte length of one tile draw-group entry."""

_HEADER = struct.Struct("<4sHHhhHHIIII3dQ")
_INSTANCE = struct.Struct("<3fHHfHBbI")
_SPECIES = struct.Struct("<IHHIBBH")
_GROUP = struct.Struct("<HIIH")

if _HEADER.size != WTI_HEADER_BYTES or _INSTANCE.size != TREE_INSTANCE_BYTES:
    raise RuntimeError("foliage struct sizes drifted from the documented contract")
if _SPECIES.size != WTI_SPECIES_BYTES or _GROUP.size != WTI_GROUP_BYTES:
    raise RuntimeError("foliage species/group struct sizes drifted from the documented contract")


@dataclass(frozen=True, slots=True)
class TreeInstance:
    """One tree-placement instance stored in a `WTI1` tile.

    Attributes:
        rtc_x: East offset from the tile centre in yards.
        rtc_y: South offset from the tile centre in yards.
        rtc_z: Up offset from the tile centre in yards.
        yaw: Rotation in `0..65535`, mapped to `[0, 2π)`.
        species: Global species index (`0..65535`).
        scale: Uniform scale.
        seed: Variation seed for colour/wind.
        flags: Bit field (bit0 foliage, bit1 shadow, bit2 wind, bit3 hero).
        lod_bias: Signed pixel-threshold bias.
        reserved: Must be zero in version 1.
    """

    rtc_x: float
    rtc_y: float
    rtc_z: float
    yaw: int
    species: int
    scale: float
    seed: int
    flags: int = 0
    lod_bias: int = 0
    reserved: int = 0


@dataclass(frozen=True, slots=True)
class TileSpecies:
    """One entry of the per-tile species table.

    Attributes:
        species_hash: Stable 32-bit hash of the species FileDataID/path/LOD/bake version.
        global_species: Index into the global `species/index.json` table.
        page: KTX2 atlas page index.
        layer_base: First layer of this species inside the page.
        views_per_side: Octahedral grid size (8 or 12).
        tile_size_log2: `log2(tile_size)` in pixels (7 = 128, 8 = 256).
        flags: Reserved species flags.
    """

    species_hash: int
    global_species: int
    page: int
    layer_base: int
    views_per_side: int
    tile_size_log2: int
    flags: int = 0


@dataclass(frozen=True, slots=True)
class TileDrawGroup:
    """A contiguous instance range sharing one atlas page.

    Attributes:
        page: KTX2 atlas page index.
        first_instance: First instance index in the tile.
        instance_count: Number of instances in the range.
        reserved: Must be zero in version 1.
    """

    page: int
    first_instance: int
    instance_count: int
    reserved: int = 0


@dataclass(frozen=True, slots=True)
class FoliageTile:
    """Decoded or to-be-encoded `WTI1` foliage tile.

    Attributes:
        tile_wx: World-grid ADT column.
        tile_wy: World-grid ADT row.
        center: Tile centre in world yards as `(x_east, y_south, z_up)`; stored as float64.
        species: Species table entries.
        instances: Tree instances, with float32 RTC positions.
        groups: Contiguous page draw groups.
        reserved: Header reserved word; must be zero in version 1.
    """

    tile_wx: int
    tile_wy: int
    center: tuple[float, float, float]
    species: tuple[TileSpecies, ...]
    instances: tuple[TreeInstance, ...]
    groups: tuple[TileDrawGroup, ...]
    reserved: int = 0


def _check_uint(value: int, bits: int, name: str, *, signed: bool = False) -> None:
    """Validate an integer against a fixed bit width.

    Args:
        value: Integer to validate.
        bits: Bit width.
        name: Field name used in the error message.
        signed: Whether the field is signed.

    Raises:
        ValueError: If `value` is not an integer or is outside the representable range.
    """
    if not isinstance(value, int):
        raise ValueError(f"{name} must be an integer, got {type(value).__name__}")
    if signed:
        low, high = -(1 << (bits - 1)), (1 << (bits - 1)) - 1
    else:
        low, high = 0, (1 << bits) - 1
    if not low <= value <= high:
        raise ValueError(f"{name} must be in [{low}, {high}], got {value}")


def _check_float(value: float, name: str, *, positive: bool = False) -> None:
    """Validate a finite float (optionally strictly positive).

    Args:
        value: Float to validate.
        name: Field name used in the error message.
        positive: Whether the value must be greater than zero.

    Raises:
        ValueError: If `value` is not finite or violates `positive`.
    """
    if not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise ValueError(f"{name} must be a finite number, got {value!r}")
    if positive and float(value) <= 0.0:
        raise ValueError(f"{name} must be > 0, got {value!r}")


def _validate_instance(instance: TreeInstance) -> None:
    """Validate every field of one instance.

    Args:
        instance: Instance to validate.

    Raises:
        ValueError: If a field is out of range or reserved is non-zero.
    """
    _check_float(instance.rtc_x, "rtc_x")
    _check_float(instance.rtc_y, "rtc_y")
    _check_float(instance.rtc_z, "rtc_z")
    _check_uint(instance.yaw, 16, "yaw")
    _check_uint(instance.species, 16, "species")
    _check_float(instance.scale, "scale", positive=True)
    _check_uint(instance.seed, 16, "seed")
    _check_uint(instance.flags, 8, "flags")
    _check_uint(instance.lod_bias, 8, "lod_bias", signed=True)
    _check_uint(instance.reserved, 32, "reserved")
    if instance.reserved != 0:
        raise ValueError("instance.reserved must be zero in WTI1")


def _validate_species(entry: TileSpecies) -> None:
    """Validate every field of one species-table entry.

    Args:
        entry: Species entry to validate.

    Raises:
        ValueError: If a field is out of range.
    """
    _check_uint(entry.species_hash, 32, "species_hash")
    _check_uint(entry.global_species, 16, "global_species")
    _check_uint(entry.page, 16, "page")
    _check_uint(entry.layer_base, 32, "layer_base")
    _check_uint(entry.views_per_side, 8, "views_per_side")
    if not 1 <= entry.views_per_side <= 32:
        raise ValueError(f"views_per_side must be in [1, 32], got {entry.views_per_side}")
    _check_uint(entry.tile_size_log2, 8, "tile_size_log2")
    if not 4 <= entry.tile_size_log2 <= 12:
        raise ValueError(f"tile_size_log2 must be in [4, 12], got {entry.tile_size_log2}")
    _check_uint(entry.flags, 16, "flags")


def _validate_group(group: TileDrawGroup, instance_count: int) -> None:
    """Validate one draw group against the tile instance count.

    Args:
        group: Draw group to validate.
        instance_count: Number of instances in the tile.

    Raises:
        ValueError: If the range is invalid or reserved is non-zero.
    """
    _check_uint(group.page, 16, "group.page")
    _check_uint(group.first_instance, 32, "group.first_instance")
    _check_uint(group.instance_count, 32, "group.instance_count")
    _check_uint(group.reserved, 16, "group.reserved")
    if group.reserved != 0:
        raise ValueError("group.reserved must be zero in WTI1")
    if group.instance_count <= 0:
        raise ValueError("group.instance_count must be > 0")
    if group.first_instance + group.instance_count > instance_count:
        raise ValueError(
            f"group [{group.first_instance}, {group.first_instance + group.instance_count}) "
            f"exceeds instance_count {instance_count}"
        )


def species_hash(file_data_id: int, path: str, lod: int, bake_version: int = 1) -> int:
    """Build the stable 32-bit species hash stored in `TileSpecies.species_hash`.

    Args:
        file_data_id: M2 FileDataID.
        path: Normalized client path of the M2.
        lod: Selected skin LOD index.
        bake_version: Baker contract version.

    Returns:
        A non-zero unsigned 32-bit hash.
    """
    _check_uint(file_data_id, 32, "file_data_id")
    _check_uint(lod, 16, "lod")
    _check_uint(bake_version, 16, "bake_version")
    material = f"{path.lower()}|{file_data_id}|{lod}|{bake_version}".encode("utf-8")
    digest = hashlib.blake2b(material, digest_size=4).digest()
    value = int.from_bytes(digest, "little")
    return value or 1


def yaw_to_radians(yaw: int) -> float:
    """Convert a `WTI1` yaw value to radians.

    Args:
        yaw: Integer yaw in `0..65535`.

    Returns:
        Angle in `[0, 2π)`.
    """
    _check_uint(yaw, 16, "yaw")
    return yaw * (2.0 * math.pi / 65536.0)


def radians_to_yaw(radians: float) -> int:
    """Convert radians to the nearest `WTI1` yaw value.

    Args:
        radians: Angle in radians.

    Returns:
        Integer yaw in `0..65535`.

    Raises:
        ValueError: If `radians` is not finite.
    """
    _check_float(radians, "radians")
    wrapped = radians % (2.0 * math.pi)
    return int(round(wrapped / (2.0 * math.pi) * 65536.0)) & 0xFFFF


def pack_tree_instance(instance: TreeInstance) -> bytes:
    """Pack one instance into its 28-byte little-endian wire form.

    Args:
        instance: Instance to pack.

    Returns:
        Exactly `TREE_INSTANCE_BYTES` bytes.

    Raises:
        ValueError: If the instance has an out-of-range field.
    """
    _validate_instance(instance)
    return _INSTANCE.pack(
        instance.rtc_x,
        instance.rtc_y,
        instance.rtc_z,
        instance.yaw,
        instance.species,
        instance.scale,
        instance.seed,
        instance.flags,
        instance.lod_bias,
        instance.reserved,
    )


def unpack_tree_instance(data: bytes | memoryview, offset: int = 0) -> TreeInstance:
    """Unpack one 28-byte instance from a buffer.

    Args:
        data: Buffer containing the instance.
        offset: Byte offset of the instance.

    Returns:
        The decoded instance.

    Raises:
        ValueError: If the buffer is too short.
    """
    if offset < 0 or offset + TREE_INSTANCE_BYTES > len(data):
        raise ValueError(
            f"instance at offset {offset} needs {TREE_INSTANCE_BYTES} bytes, buffer has {len(data)}"
        )
    (
        rtc_x,
        rtc_y,
        rtc_z,
        yaw,
        species,
        scale,
        seed,
        flags,
        lod_bias,
        reserved,
    ) = _INSTANCE.unpack_from(data, offset)
    return TreeInstance(
        rtc_x=rtc_x,
        rtc_y=rtc_y,
        rtc_z=rtc_z,
        yaw=yaw,
        species=species,
        scale=scale,
        seed=seed,
        flags=flags,
        lod_bias=lod_bias,
        reserved=reserved,
    )


def pack_species_entry(entry: TileSpecies) -> bytes:
    """Pack one species-table entry into its 16-byte wire form.

    Args:
        entry: Species entry to pack.

    Returns:
        Exactly `WTI_SPECIES_BYTES` bytes.

    Raises:
        ValueError: If the entry has an out-of-range field.
    """
    _validate_species(entry)
    return _SPECIES.pack(
        entry.species_hash,
        entry.global_species,
        entry.page,
        entry.layer_base,
        entry.views_per_side,
        entry.tile_size_log2,
        entry.flags,
    )


def unpack_species_entry(data: bytes | memoryview, offset: int = 0) -> TileSpecies:
    """Unpack one 16-byte species entry from a buffer.

    Args:
        data: Buffer containing the entry.
        offset: Byte offset of the entry.

    Returns:
        The decoded species entry.

    Raises:
        ValueError: If the buffer is too short.
    """
    if offset < 0 or offset + WTI_SPECIES_BYTES > len(data):
        raise ValueError(
            f"species entry at offset {offset} needs {WTI_SPECIES_BYTES} bytes, buffer has {len(data)}"
        )
    (
        entry_hash,
        global_species,
        page,
        layer_base,
        views_per_side,
        tile_size_log2,
        flags,
    ) = _SPECIES.unpack_from(data, offset)
    return TileSpecies(
        species_hash=entry_hash,
        global_species=global_species,
        page=page,
        layer_base=layer_base,
        views_per_side=views_per_side,
        tile_size_log2=tile_size_log2,
        flags=flags,
    )


def pack_group(group: TileDrawGroup) -> bytes:
    """Pack one draw group into its 12-byte wire form.

    Args:
        group: Group to pack.

    Returns:
        Exactly `WTI_GROUP_BYTES` bytes.

    Raises:
        ValueError: If the group is invalid.
    """
    _validate_group(group, (1 << 32) - 1)
    return _GROUP.pack(group.page, group.first_instance, group.instance_count, group.reserved)


def build_wti_tile(tile: FoliageTile) -> bytes:
    """Encode a complete `WTI1` tile.

    Layout: 64-byte header, species table, instances, then draw groups. All offsets are absolute from the start of
    the tile.

    Args:
        tile: Tile to encode.

    Returns:
        The complete little-endian `WTI1` payload.

    Raises:
        ValueError: If a field, offset, or list length is invalid.
    """
    _check_uint(tile.tile_wx, 16, "tile_wx", signed=True)
    _check_uint(tile.tile_wy, 16, "tile_wy", signed=True)
    _check_uint(tile.reserved, 64, "reserved")
    if tile.reserved != 0:
        raise ValueError("tile.reserved must be zero in WTI1")
    for value in tile.center:
        _check_float(value, "center")
    if not tile.species:
        raise ValueError("tile.species must not be empty")
    if not tile.instances:
        raise ValueError("tile.instances must not be empty")
    if len(tile.species) > 0xFFFF or len(tile.groups) > 0xFFFF:
        raise ValueError("species/group counts must fit in uint16")
    if len(tile.instances) > 0xFFFFFFFF:
        raise ValueError("instance count must fit in uint32")
    for entry in tile.species:
        _validate_species(entry)
    for instance in tile.instances:
        _validate_instance(instance)
    for group in tile.groups:
        _validate_group(group, len(tile.instances))

    species_offset = WTI_HEADER_BYTES
    instance_offset = species_offset + len(tile.species) * WTI_SPECIES_BYTES
    group_offset = instance_offset + len(tile.instances) * TREE_INSTANCE_BYTES
    header = _HEADER.pack(
        WTI_MAGIC,
        WTI_VERSION,
        WTI_HEADER_BYTES,
        tile.tile_wx,
        tile.tile_wy,
        len(tile.species),
        len(tile.groups),
        len(tile.instances),
        species_offset,
        instance_offset,
        group_offset,
        tile.center[0],
        tile.center[1],
        tile.center[2],
        tile.reserved,
    )
    body = bytearray(header)
    for entry in tile.species:
        body += pack_species_entry(entry)
    for instance in tile.instances:
        body += pack_tree_instance(instance)
    for group in tile.groups:
        body += pack_group(group)
    return bytes(body)


def parse_wti_tile(data: bytes | memoryview) -> FoliageTile:
    """Decode and validate a complete `WTI1` tile.

    Args:
        data: Raw tile bytes.

    Returns:
        The decoded tile.

    Raises:
        ValueError: If the magic/version/length/offsets or any record is invalid.
    """
    if len(data) < WTI_HEADER_BYTES:
        raise ValueError(f"WTI1 tile needs at least {WTI_HEADER_BYTES} bytes, got {len(data)}")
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
    ) = _HEADER.unpack_from(data, 0)
    if magic != WTI_MAGIC:
        raise ValueError(f"invalid WTI1 magic: {magic!r}")
    if version != WTI_VERSION:
        raise ValueError(f"unsupported WTI1 version {version}, expected {WTI_VERSION}")
    if header_bytes != WTI_HEADER_BYTES:
        raise ValueError(f"invalid WTI1 header size {header_bytes}, expected {WTI_HEADER_BYTES}")
    if reserved != 0:
        raise ValueError("WTI1 header reserved must be zero")
    if species_count == 0 or instance_count == 0:
        raise ValueError("WTI1 tile must contain at least one species and one instance")
    expected_species_offset = WTI_HEADER_BYTES
    expected_instance_offset = expected_species_offset + species_count * WTI_SPECIES_BYTES
    expected_group_offset = expected_instance_offset + instance_count * TREE_INSTANCE_BYTES
    if (species_offset, instance_offset, group_offset) != (
        expected_species_offset,
        expected_instance_offset,
        expected_group_offset,
    ):
        raise ValueError(
            "WTI1 offsets do not match the contiguous layout: "
            f"got {(species_offset, instance_offset, group_offset)}, "
            f"expected {(expected_species_offset, expected_instance_offset, expected_group_offset)}"
        )
    end = expected_group_offset + group_count * WTI_GROUP_BYTES
    if len(data) != end:
        raise ValueError(f"WTI1 tile length is {len(data)}, expected {end}")

    species = tuple(
        unpack_species_entry(data, species_offset + i * WTI_SPECIES_BYTES)
        for i in range(species_count)
    )
    instances = tuple(
        unpack_tree_instance(data, instance_offset + i * TREE_INSTANCE_BYTES)
        for i in range(instance_count)
    )
    groups = tuple(
        _unpack_group(data, group_offset + i * WTI_GROUP_BYTES) for i in range(group_count)
    )
    for entry in species:
        _validate_species(entry)
    for instance in instances:
        _validate_instance(instance)
    for group in groups:
        _validate_group(group, instance_count)
    return FoliageTile(
        tile_wx=tile_wx,
        tile_wy=tile_wy,
        center=(center_x, center_y, center_z),
        species=species,
        instances=instances,
        groups=groups,
        reserved=reserved,
    )


def _unpack_group(data: bytes | memoryview, offset: int) -> TileDrawGroup:
    """Unpack one 12-byte draw group from a buffer.

    Args:
        data: Buffer containing the group.
        offset: Byte offset of the group.

    Returns:
        The decoded group.

    Raises:
        ValueError: If the buffer is too short.
    """
    if offset < 0 or offset + WTI_GROUP_BYTES > len(data):
        raise ValueError(
            f"group at offset {offset} needs {WTI_GROUP_BYTES} bytes, buffer has {len(data)}"
        )
    page, first_instance, instance_count, reserved = _GROUP.unpack_from(data, offset)
    return TileDrawGroup(
        page=page,
        first_instance=first_instance,
        instance_count=instance_count,
        reserved=reserved,
    )
