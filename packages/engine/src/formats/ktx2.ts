/**
 * KTX2 header reader: the 80-byte header, the level index, the key-value data and the supercompression data bounds.
 *
 * This decoder reads the container only. Basis UASTC transcoding and Zstd decompression run in the decode worker. The
 * reader gives those steps the byte ranges and the scheme, and it never guesses a layout.
 *
 * Layout (little-endian): identifier (12 bytes), `vkFormat`, `typeSize`, `pixelWidth`, `pixelHeight`, `pixelDepth`,
 * `layerCount`, `faceCount`, `levelCount`, `supercompressionScheme` (uint32 each), DFD offset and length, KVD offset and
 * length (uint32 each), SGD offset and length (uint64 each), then one level index entry per level: `byteOffset`,
 * `byteLength`, `uncompressedByteLength` (uint64 each).
 *
 * Supercompression scheme values: `0` none, `1` BasisLZ, `2` Zstandard (written by `foliage-repack`), `3` ZLIB. Other
 * values are rejected.
 *
 * This module is pure.
 */

import { type BinaryInput, bytesAt, decodeUtf8, readU64, requireBytes, toDataView } from "./binary.js";
import { FormatError } from "./format-error.js";

/** Format name used in errors. */
const FORMAT = "KTX2";

/** Bytes of the KTX2 identifier. */
const IDENTIFIER = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

/** Size of the fixed header in bytes. */
export const KTX2_HEADER_BYTES = 80;

/** Size of one level index entry in bytes. */
export const KTX2_LEVEL_INDEX_BYTES = 24;

/** Supercompression schemes by their header value. */
export const KTX2_SUPERCOMPRESSION = Object.freeze({
  none: 0,
  basisLz: 1,
  zstd: 2,
  zlib: 3,
} as const);

/** Name of a supercompression scheme. */
export type Ktx2SupercompressionName = "none" | "basislz" | "zstd" | "zlib";

/** A byte range inside the file. */
export interface Ktx2Range {
  /** Offset from the start of the file, in bytes. */
  readonly offset: number;
  /** Length in bytes. `0` when the section is absent. */
  readonly length: number;
}

/** One mip level of the level index. */
export interface Ktx2Level {
  /** Offset of the level data from the start of the file. */
  readonly byteOffset: number;
  /** Stored length, after supercompression. */
  readonly byteLength: number;
  /** Length after decompression. Equals `byteLength` without supercompression. */
  readonly uncompressedByteLength: number;
}

/** Parsed KTX2 container header. */
export interface Ktx2Info {
  /** Vulkan format enum of the data (`0` when the format is described only by the DFD). */
  readonly vkFormat: number;
  /** Size of one element in bytes for uncompressed formats, `1` for block-compressed ones. */
  readonly typeSize: number;
  /** Width of level 0 in texels. */
  readonly pixelWidth: number;
  /** Height of level 0 in texels, `0` for 1D textures. */
  readonly pixelHeight: number;
  /** Depth of level 0 in texels, `0` for 2D textures. */
  readonly pixelDepth: number;
  /** Number of array layers, at least `1`. A value of `0` in the header is read as `1`. */
  readonly layerCount: number;
  /** Number of faces, always `1` for supported files. */
  readonly faceCount: number;
  /** Number of mip levels stored in the file. */
  readonly levelCount: number;
  /** Supercompression scheme value from the header. */
  readonly supercompressionScheme: number;
  /** Supercompression scheme name. */
  readonly supercompression: Ktx2SupercompressionName;
  /** Data format descriptor bytes range. */
  readonly dfd: Ktx2Range;
  /** Key-value data bytes range. */
  readonly kvd: Ktx2Range;
  /** Supercompression global data bytes range (BasisLZ tables). */
  readonly sgd: Ktx2Range;
  /** Level index, level 0 first. */
  readonly levels: readonly Ktx2Level[];
  /** Key-value entries. Values are the raw bytes, without the trailing NUL of the key. */
  readonly keyValues: ReadonlyMap<string, Uint8Array>;
}

/**
 * Parses the header, level index and key-value data of a KTX2 file.
 *
 * @param input - File bytes. Only the header and index are read; level data is not copied.
 * @returns The parsed container information.
 * @throws {FormatError} With code `bad-magic`, `truncated`, `invalid-field`, `unsupported-feature` (multi-face
 * cubemaps, 3D textures, unknown supercompression) or `invalid-index` when a range does not fit the file.
 */
export function parseKtx2Header(input: BinaryInput): Ktx2Info {
  const view = toDataView(input);
  requireBytes(FORMAT, view, 0, KTX2_HEADER_BYTES);
  for (let i = 0; i < IDENTIFIER.length; i++) {
    if (view.getUint8(i) !== IDENTIFIER[i]) {
      throw new FormatError(FORMAT, "bad-magic", "identifier does not match KTX 2.0", i);
    }
  }

  const vkFormat = view.getUint32(12, true);
  const typeSize = view.getUint32(16, true);
  const pixelWidth = view.getUint32(20, true);
  const pixelHeight = view.getUint32(24, true);
  const pixelDepth = view.getUint32(28, true);
  const layerCount = Math.max(1, view.getUint32(32, true));
  const faceCount = view.getUint32(36, true);
  const levelCount = view.getUint32(40, true);
  const schemeValue = view.getUint32(44, true);
  const dfd = readRange(view, 48, 52);
  const kvd = readRange(view, 56, 60);
  const sgd = { offset: readU64(FORMAT, view, 64), length: readU64(FORMAT, view, 72) };

  if (pixelWidth === 0) {
    throw new FormatError(FORMAT, "invalid-field", "pixelWidth must be positive", 20);
  }
  if (faceCount !== 1) {
    throw new FormatError(FORMAT, "unsupported-feature", `faceCount ${faceCount} is not supported`, 36);
  }
  if (pixelDepth !== 0) {
    throw new FormatError(FORMAT, "unsupported-feature", "3D textures are not supported", 28);
  }
  if (levelCount === 0) {
    throw new FormatError(FORMAT, "invalid-field", "levelCount must be at least 1", 40);
  }
  const supercompression = supercompressionName(schemeValue);

  requireBytes(FORMAT, view, KTX2_HEADER_BYTES, levelCount * KTX2_LEVEL_INDEX_BYTES);
  const levels: Ktx2Level[] = [];
  for (let i = 0; i < levelCount; i++) {
    const at = KTX2_HEADER_BYTES + i * KTX2_LEVEL_INDEX_BYTES;
    const level: Ktx2Level = {
      byteOffset: readU64(FORMAT, view, at),
      byteLength: readU64(FORMAT, view, at + 8),
      uncompressedByteLength: readU64(FORMAT, view, at + 16),
    };
    if (level.byteOffset + level.byteLength > view.byteLength) {
      throw new FormatError(FORMAT, "invalid-index", `level ${i} runs past the end of the file`, at);
    }
    levels.push(level);
  }

  for (const [name, range] of [
    ["DFD", dfd],
    ["KVD", kvd],
    ["SGD", sgd],
  ] as const) {
    if (range.length > 0 && range.offset + range.length > view.byteLength) {
      throw new FormatError(FORMAT, "invalid-index", `${name} runs past the end of the file`);
    }
  }

  return {
    vkFormat,
    typeSize,
    pixelWidth,
    pixelHeight,
    pixelDepth,
    layerCount,
    faceCount,
    levelCount,
    supercompressionScheme: schemeValue,
    supercompression,
    dfd,
    kvd,
    sgd,
    levels,
    keyValues: readKeyValues(view, kvd),
  };
}

/**
 * Returns the value of a key-value entry as a UTF-8 string.
 *
 * @param info - Parsed container information.
 * @param key - Key to look up, for example `"KTXwriter"`.
 * @returns The string value without a trailing NUL, or `undefined` when the key is absent.
 */
export function ktx2StringValue(info: Ktx2Info, key: string): string | undefined {
  const value = info.keyValues.get(key);
  if (value === undefined) {
    return undefined;
  }
  let end = value.length;
  while (end > 0 && value[end - 1] === 0) {
    end -= 1;
  }
  return decodeUtf8(value.subarray(0, end));
}

/**
 * Reads an offset and length pair of `uint32` fields.
 *
 * @param view - Source view.
 * @param offsetField - Byte offset of the `uint32` offset field.
 * @param lengthField - Byte offset of the `uint32` length field.
 * @returns The range.
 */
function readRange(view: DataView, offsetField: number, lengthField: number): Ktx2Range {
  return { offset: view.getUint32(offsetField, true), length: view.getUint32(lengthField, true) };
}

/**
 * Maps a supercompression header value to its name.
 *
 * @param value - Header value.
 * @returns The scheme name.
 * @throws {FormatError} With code `unsupported-feature` for values this reader does not know.
 */
function supercompressionName(value: number): Ktx2SupercompressionName {
  switch (value) {
    case KTX2_SUPERCOMPRESSION.none:
      return "none";
    case KTX2_SUPERCOMPRESSION.basisLz:
      return "basislz";
    case KTX2_SUPERCOMPRESSION.zstd:
      return "zstd";
    case KTX2_SUPERCOMPRESSION.zlib:
      return "zlib";
    default:
      throw new FormatError(FORMAT, "unsupported-feature", `supercompression scheme ${value} is not known`, 44);
  }
}

/**
 * Reads the key-value data. Each entry is a `uint32` length followed by a NUL-terminated key and its value; entries are
 * padded to a 4-byte boundary.
 *
 * @param view - Source view.
 * @param range - Key-value data range. An empty range gives an empty map.
 * @returns The entries keyed by their UTF-8 names.
 * @throws {FormatError} With code `invalid-field` when an entry does not fit the range.
 */
function readKeyValues(view: DataView, range: Ktx2Range): Map<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  if (range.length === 0) {
    return entries;
  }
  const end = range.offset + range.length;
  let cursor = range.offset;
  while (cursor < end) {
    if (cursor + 4 > end) {
      throw new FormatError(FORMAT, "invalid-field", "key-value entry length is cut off", cursor);
    }
    const entryLength = view.getUint32(cursor, true);
    const body = cursor + 4;
    if (body + entryLength > end) {
      throw new FormatError(FORMAT, "invalid-field", "key-value entry runs past the section", cursor);
    }
    let nul = body;
    while (nul < body + entryLength && view.getUint8(nul) !== 0) {
      nul += 1;
    }
    if (nul >= body + entryLength) {
      throw new FormatError(FORMAT, "invalid-field", "key is not NUL-terminated", body);
    }
    const key = decodeUtf8(bytesAt(view, body, nul - body));
    const value = bytesAt(view, nul + 1, body + entryLength - (nul + 1));
    entries.set(key, value);
    cursor = body + entryLength;
    cursor += (4 - (cursor % 4)) % 4;
  }
  return entries;
}
