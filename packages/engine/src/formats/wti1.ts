/**
 * Decoder for `WTI1`, the foliage instance tile (`/tiles/foliage/{wx}_{wy}.wti`), version 1.
 *
 * Layout (little-endian, all offsets absolute from the start of the tile):
 *
 * | Offset | Size | Field |
 * |---|---|---|
 * | 0 | 4 | magic `WTI1` |
 * | 4 | 2 | version (`1`) |
 * | 6 | 2 | header bytes (`64`) |
 * | 8 | 2 | tile column `wx` (int16) |
 * | 10 | 2 | tile row `wy` (int16) |
 * | 12 | 2 | species count |
 * | 14 | 2 | draw group count |
 * | 16 | 4 | instance count |
 * | 20 | 4 | species table offset (`64`) |
 * | 24 | 4 | instance table offset |
 * | 28 | 4 | draw group table offset |
 * | 32 | 24 | tile centre, float64 `x`, `y`, `z` in yards |
 * | 56 | 8 | reserved (`0`) |
 *
 * Species entry (16 bytes): `uint32 hash`, `uint16 globalSpecies`, `uint16 page`, `uint32 layerBase`, `uint8
 * viewsPerSide`, `uint8 tileSizeLog2`, `uint16 flags`. Instance (28 bytes): `float32 rtc[3]`, `uint16 yaw`, `uint16
 * species`, `float32 scale`, `uint16 seed`, `uint8 flags`, `int8 lodBias`, `uint32 reserved`. Draw group (12 bytes):
 * `uint16 page`, `uint32 firstInstance`, `uint32 instanceCount`, `uint16 reserved`.
 *
 * The instance table is also exposed as raw bytes, in the same 28-byte layout, for direct upload.
 *
 * This module is pure. Its checks match the Python importer (`importer/src/wowmap_import/foliage.py`).
 */

import { type BinaryInput, bytesAt, requireBytes, toDataView } from "./binary.js";
import { FormatError } from "./format-error.js";

/** Format name used in errors. */
const FORMAT = "WTI1";

/** Magic bytes. */
export const WTI1_MAGIC = "WTI1";

/** The only version this decoder accepts. */
export const WTI1_VERSION = 1;

/** Header size in bytes. */
export const WTI1_HEADER_BYTES = 64;

/** Size of one species entry in bytes. */
export const WTI1_SPECIES_BYTES = 16;

/** Size of one instance record in bytes. */
export const WTI1_INSTANCE_BYTES = 28;

/** Size of one draw group entry in bytes. */
export const WTI1_GROUP_BYTES = 12;

/** One entry of the per-tile species table. */
export interface Wti1Species {
  /** Stable 32-bit hash of the species. */
  readonly speciesHash: number;
  /** Index into the global species table. */
  readonly globalSpecies: number;
  /** Atlas page index. */
  readonly page: number;
  /** First layer of the species inside its page. */
  readonly layerBase: number;
  /** Octahedral views per side, `1..32`. */
  readonly viewsPerSide: number;
  /** `log2` of the impostor tile size in pixels, `4..12`. */
  readonly tileSizeLog2: number;
  /** Reserved species flags. */
  readonly flags: number;
}

/** One tree placement. */
export interface Wti1Instance {
  /** East offset from the tile centre, in yards. */
  readonly rtcX: number;
  /** South offset from the tile centre, in yards. */
  readonly rtcY: number;
  /** Up offset from the tile centre, in yards. */
  readonly rtcZ: number;
  /** Yaw in `0..65535`, mapped to `[0, 2pi)` by {@link wti1YawToRadians}. */
  readonly yaw: number;
  /** Index into the tile species table. */
  readonly species: number;
  /** Uniform scale, positive. */
  readonly scale: number;
  /** Variation seed. */
  readonly seed: number;
  /** Bit field: bit 0 foliage, bit 1 shadow, bit 2 wind, bit 3 hero. */
  readonly flags: number;
  /** Signed pixel-threshold bias for the LOD decision. */
  readonly lodBias: number;
}

/** A contiguous instance range that shares one atlas page. */
export interface Wti1DrawGroup {
  /** Atlas page index. */
  readonly page: number;
  /** First instance index of the range. */
  readonly firstInstance: number;
  /** Number of instances in the range, `> 0`. */
  readonly instanceCount: number;
}

/** A decoded `WTI1` tile. */
export interface Wti1Tile {
  /** Format version, always `1`. */
  readonly version: number;
  /** Tile column in the world grid. */
  readonly tileWx: number;
  /** Tile row in the world grid. */
  readonly tileWy: number;
  /** Tile centre in world yards, float64. */
  readonly center: { readonly x: number; readonly y: number; readonly z: number };
  /** Species table. */
  readonly species: readonly Wti1Species[];
  /** Instances, decoded. */
  readonly instances: readonly Wti1Instance[];
  /** Draw groups. */
  readonly groups: readonly Wti1DrawGroup[];
  /** The instance table as raw 28-byte records, ready for upload. It shares the input buffer. */
  readonly instanceBytes: Uint8Array;
}

/**
 * Converts a `WTI1` yaw value to radians.
 *
 * @param yaw - Yaw value in `0..65535`.
 * @returns The angle in radians, `yaw * 2pi / 65536`.
 * @throws {RangeError} When `yaw` is not an integer in `0..65535`.
 */
export function wti1YawToRadians(yaw: number): number {
  if (!Number.isInteger(yaw) || yaw < 0 || yaw > 0xffff) {
    throw new RangeError(`yaw must be an integer in 0..65535, got ${yaw}`);
  }
  return yaw * ((2 * Math.PI) / 65536);
}

/**
 * Decodes and validates a complete `WTI1` tile.
 *
 * @param input - Tile bytes. The raw instance records in the result share this buffer.
 * @returns The decoded tile.
 * @throws {FormatError} With code `bad-magic`, `unsupported-version`, `truncated`, `invalid-field` or
 * `unsupported-feature` when the data does not match the format.
 */
export function parseWti1(input: BinaryInput): Wti1Tile {
  const view = toDataView(input);
  requireBytes(FORMAT, view, 0, WTI1_HEADER_BYTES);
  const magic = readAscii(view, 0, 4);
  if (magic !== WTI1_MAGIC) {
    throw new FormatError(FORMAT, "bad-magic", `invalid magic "${magic}"`, 0);
  }
  const version = view.getUint16(4, true);
  if (version !== WTI1_VERSION) {
    throw new FormatError(FORMAT, "unsupported-version", `version ${version}, expected ${WTI1_VERSION}`, 4);
  }
  const headerBytes = view.getUint16(6, true);
  if (headerBytes !== WTI1_HEADER_BYTES) {
    throw new FormatError(FORMAT, "invalid-field", `header size ${headerBytes}, expected ${WTI1_HEADER_BYTES}`, 6);
  }
  const tileWx = view.getInt16(8, true);
  const tileWy = view.getInt16(10, true);
  const speciesCount = view.getUint16(12, true);
  const groupCount = view.getUint16(14, true);
  const instanceCount = view.getUint32(16, true);
  const speciesOffset = view.getUint32(20, true);
  const instanceOffset = view.getUint32(24, true);
  const groupOffset = view.getUint32(28, true);
  const center = { x: view.getFloat64(32, true), y: view.getFloat64(40, true), z: view.getFloat64(48, true) };
  if (view.getUint32(56, true) !== 0 || view.getUint32(60, true) !== 0) {
    throw new FormatError(FORMAT, "invalid-field", "header reserved word must be zero", 56);
  }
  if (speciesCount === 0 || instanceCount === 0) {
    throw new FormatError(FORMAT, "invalid-field", "tile needs at least one species and one instance", 12);
  }

  const expectedSpeciesOffset = WTI1_HEADER_BYTES;
  const expectedInstanceOffset = expectedSpeciesOffset + speciesCount * WTI1_SPECIES_BYTES;
  const expectedGroupOffset = expectedInstanceOffset + instanceCount * WTI1_INSTANCE_BYTES;
  if (
    speciesOffset !== expectedSpeciesOffset ||
    instanceOffset !== expectedInstanceOffset ||
    groupOffset !== expectedGroupOffset
  ) {
    throw new FormatError(FORMAT, "invalid-field", "offsets do not match the contiguous layout", 20);
  }
  const end = expectedGroupOffset + groupCount * WTI1_GROUP_BYTES;
  if (view.byteLength !== end) {
    throw new FormatError(FORMAT, "invalid-field", `length ${view.byteLength}, expected ${end}`);
  }

  const species: Wti1Species[] = [];
  for (let i = 0; i < speciesCount; i++) {
    species.push(readSpecies(view, speciesOffset + i * WTI1_SPECIES_BYTES));
  }
  const instances: Wti1Instance[] = [];
  for (let i = 0; i < instanceCount; i++) {
    instances.push(readInstance(view, instanceOffset + i * WTI1_INSTANCE_BYTES));
  }
  const groups: Wti1DrawGroup[] = [];
  for (let i = 0; i < groupCount; i++) {
    groups.push(readGroup(view, groupOffset + i * WTI1_GROUP_BYTES, instanceCount));
  }

  return {
    version,
    tileWx,
    tileWy,
    center,
    species,
    instances,
    groups,
    instanceBytes: bytesAt(view, instanceOffset, instanceCount * WTI1_INSTANCE_BYTES),
  };
}

/**
 * Reads an ASCII string of fixed length.
 *
 * @param view - Source view.
 * @param offset - Start offset.
 * @param length - Number of bytes.
 * @returns The characters as a string.
 */
function readAscii(view: DataView, offset: number, length: number): string {
  let text = "";
  for (let i = 0; i < length; i++) {
    text += String.fromCharCode(view.getUint8(offset + i));
  }
  return text;
}

/**
 * Reads and validates one species entry.
 *
 * @param view - Source view.
 * @param offset - Offset of the entry.
 * @returns The species entry.
 * @throws {FormatError} When `viewsPerSide` or `tileSizeLog2` is out of range.
 */
function readSpecies(view: DataView, offset: number): Wti1Species {
  const species: Wti1Species = {
    speciesHash: view.getUint32(offset, true),
    globalSpecies: view.getUint16(offset + 4, true),
    page: view.getUint16(offset + 6, true),
    layerBase: view.getUint32(offset + 8, true),
    viewsPerSide: view.getUint8(offset + 12),
    tileSizeLog2: view.getUint8(offset + 13),
    flags: view.getUint16(offset + 14, true),
  };
  if (species.viewsPerSide < 1 || species.viewsPerSide > 32) {
    throw new FormatError(FORMAT, "invalid-field", `viewsPerSide ${species.viewsPerSide} is outside 1..32`, offset);
  }
  if (species.tileSizeLog2 < 4 || species.tileSizeLog2 > 12) {
    throw new FormatError(FORMAT, "invalid-field", `tileSizeLog2 ${species.tileSizeLog2} is outside 4..12`, offset);
  }
  return species;
}

/**
 * Reads and validates one instance record.
 *
 * @param view - Source view.
 * @param offset - Offset of the record.
 * @returns The instance.
 * @throws {FormatError} When a float is not finite, the scale is not positive, or the reserved word is not zero.
 */
function readInstance(view: DataView, offset: number): Wti1Instance {
  const instance: Wti1Instance = {
    rtcX: view.getFloat32(offset, true),
    rtcY: view.getFloat32(offset + 4, true),
    rtcZ: view.getFloat32(offset + 8, true),
    yaw: view.getUint16(offset + 12, true),
    species: view.getUint16(offset + 14, true),
    scale: view.getFloat32(offset + 16, true),
    seed: view.getUint16(offset + 20, true),
    flags: view.getUint8(offset + 22),
    lodBias: view.getInt8(offset + 23),
  };
  if (![instance.rtcX, instance.rtcY, instance.rtcZ, instance.scale].every(Number.isFinite)) {
    throw new FormatError(FORMAT, "invalid-field", "instance position or scale is not finite", offset);
  }
  if (instance.scale <= 0) {
    throw new FormatError(FORMAT, "invalid-field", "instance scale must be positive", offset + 16);
  }
  if (view.getUint32(offset + 24, true) !== 0) {
    throw new FormatError(FORMAT, "invalid-field", "instance reserved word must be zero", offset + 24);
  }
  return instance;
}

/**
 * Reads and validates one draw group against the instance count.
 *
 * @param view - Source view.
 * @param offset - Offset of the group.
 * @param instanceCount - Number of instances in the tile.
 * @returns The draw group.
 * @throws {FormatError} When the group is empty, out of range or its reserved word is not zero.
 */
function readGroup(view: DataView, offset: number, instanceCount: number): Wti1DrawGroup {
  const group: Wti1DrawGroup = {
    page: view.getUint16(offset, true),
    firstInstance: view.getUint32(offset + 2, true),
    instanceCount: view.getUint32(offset + 6, true),
  };
  if (view.getUint16(offset + 10, true) !== 0) {
    throw new FormatError(FORMAT, "invalid-field", "draw group reserved word must be zero", offset + 10);
  }
  if (group.instanceCount <= 0) {
    throw new FormatError(FORMAT, "invalid-field", "draw group instance count must be positive", offset + 6);
  }
  if (group.firstInstance + group.instanceCount > instanceCount) {
    throw new FormatError(FORMAT, "invalid-field", "draw group exceeds the instance count", offset);
  }
  return group;
}
