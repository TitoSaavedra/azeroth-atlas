/**
 * Decoder for `WMB2` version 2 and version 3, the building mesh tile (`/tiles/3d/{wx}_{wy}.wmb` and the 4 x 4 chunks).
 *
 * Shared 16-byte header (little-endian):
 *
 * | Offset | Size | Field |
 * |---|---|---|
 * | 0 | 4 | magic `WMB2` |
 * | 4 | 4 | version (`2` or `3`) |
 * | 8 | 4 | vertex count (`0` = valid 16-byte empty tile) |
 * | 12 | 4 | batch count |
 *
 * Version 2 layout:
 * - Batch table at offset 16 (`batchCount * 12` bytes): `uint32 textureFdid`, `uint32 firstVertex`,
 *   `uint32 vertexCount` (positive multiple of 3).
 * - Uncompressed vertices follow the batch table, 28 bytes each.
 *
 * Version 3 layout (meshopt-compressed streams):
 * - 16-byte extension header at offset 16..32: `uint32 indexCount` (multiple of 3), `uint32 vertexStreamBytes`,
 *   `uint32 indexStreamBytes`, `uint32 flags` (bit 0 = KTX2 textures; bits 1..31 must be `0`).
 * - Batch table at offset 32 (`batchCount * 12` bytes): `uint32 textureFdid`, `uint32 firstIndex` (multiple of 3),
 *   `uint32 indexCount` (positive multiple of 3, `firstIndex + indexCount <= totalIndexCount`).
 * - Meshopt v0 vertex stream (`vertexStreamBytes`, 28-byte stride) followed by meshopt v1 index stream
 *   (`indexStreamBytes`, `uint32` triangle indices).
 *
 * Bit 31 of `textureFdid` marks a foliage batch (`WMB_BATCH_FLAG_FOLIAGE` in the importer); `0` in the low bits means
 * an untextured batch with the per-vertex colour.
 *
 * Vertices are 28 bytes each: `float32 x_norm, y_norm` (world position divided by the world extent),
 * `float32 z_yards`, `float32 u, v`, `int8 nx, ny, nz`, `int8 pad`, `uint8 r, g, b`, `uint8 pad`.
 *
 * This module is pure. An empty tile (`0` vertices, `0` batches) is accepted; the importer writes it for empty cells.
 */

import { type BinaryInput, toDataView } from "./binary.js";
import { FormatError } from "./format-error.js";
import { decodeIndexBuffer, decodeVertexBuffer } from "./meshopt.js";

/** Format name used in errors. */
const FORMAT = "WMB2";

/** Header size in bytes. */
export const WMB2_HEADER_BYTES = 16;

/** Extension header size in bytes for version 3 non-empty tiles. */
export const WMB2_V3_EXT_HEADER_BYTES = 16;

/** Batch entry size in bytes. */
export const WMB2_BATCH_BYTES = 12;

/** Vertex size in bytes. */
export const WMB2_VERTEX_BYTES = 28;

/** Version 2 constant (uncompressed vertices, non-indexed). */
export const WMB2_VERSION = 2;

/** Version 3 constant (meshopt-compressed vertex and index streams). */
export const WMB2_VERSION_V3 = 3;

/** Bit 31 of a batch texture field: foliage batch. */
export const WMB2_FOLIAGE_FLAG = 0x80000000;

/** Bit 0 of the v3 extension header `flags`: building textures are KTX2 (`1`) or WebP (`0`). */
export const WMB2_FLAG_KTX2_TEXTURES = 0x00000001;

/** One batch of the tile: a run of vertices (v2) or indices (v3) that share a texture. */
export interface Wmb2Batch {
  /** Texture FileDataID, `0` for untextured. Bit 31 (the foliage flag) is removed. */
  readonly textureFdid: number;
  /** `true` when bit 31 of the stored texture field marks a foliage batch. */
  readonly foliage: boolean;
  /** Index of the first vertex of the batch (for v3, equals `firstIndex`). */
  readonly firstVertex: number;
  /** Number of vertices in the batch, a multiple of 3 (for v3, equals `indexCount`). */
  readonly vertexCount: number;
  /** Index of the first triangle index in `Wmb2Mesh.indices` (present for v3). */
  readonly firstIndex?: number;
  /** Number of triangle indices in the batch, a positive multiple of 3 (present for v3). */
  readonly indexCount?: number;
}

/** A decoded `WMB2` version 2 or version 3 tile. Arrays are copies. */
export interface Wmb2Mesh {
  /** Format version (`2` or `3`). */
  readonly version: number;
  /** Number of vertices. */
  readonly vertexCount: number;
  /** Batches in file order. */
  readonly batches: readonly Wmb2Batch[];
  /** Positions, `3` floats per vertex: `x_norm`, `y_norm` (fraction of the world extent) and `z_yards`. */
  readonly positions: Float32Array;
  /** Texture coordinates, `2` floats per vertex; `v` has its origin at the top-left. */
  readonly uvs: Float32Array;
  /** Normals, `3` floats per vertex, `int8 / 127`. */
  readonly normals: Float32Array;
  /** Diffuse colours, `3` bytes per vertex: `r, g, b`. */
  readonly colors: Uint8Array;
  /** Decoded triangle index buffer (present for version 3). */
  readonly indices?: Uint32Array;
  /** `true` when v3 `flags` bit 0 indicates KTX2 textures; `false` for WebP (present for version 3). */
  readonly usesKtx2Textures?: boolean;
}

/**
 * Decodes and validates a `WMB2` version 2 or version 3 tile.
 *
 * @param input - Tile bytes. The result copies what it needs.
 * @returns The decoded tile.
 * @throws {FormatError} With code `bad-magic`, `unsupported-version`, `truncated` or `invalid-field` when the data does
 * not match the format.
 */
export function parseWmb2(input: BinaryInput): Wmb2Mesh {
  const view = toDataView(input);
  if (view.byteLength < WMB2_HEADER_BYTES) {
    throw new FormatError(FORMAT, "truncated", `need ${WMB2_HEADER_BYTES} bytes, got ${view.byteLength}`, 0);
  }
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== "WMB2") {
    throw new FormatError(FORMAT, "bad-magic", `invalid magic "${magic}"`, 0);
  }
  const version = view.getUint32(4, true);
  if (version === WMB2_VERSION) {
    return parseWmb2V2(view);
  }
  if (version === WMB2_VERSION_V3) {
    return parseWmb2V3(view);
  }
  throw new FormatError(
    FORMAT,
    "unsupported-version",
    `version ${version}, this decoder reads ${WMB2_VERSION} or ${WMB2_VERSION_V3}`,
    4,
  );
}

/**
 * Decodes a `WMB2` version 2 tile.
 *
 * @param view - Source view with verified magic and version 2.
 * @returns The decoded tile.
 * @throws {FormatError} When the tile length or a batch entry is invalid.
 */
function parseWmb2V2(view: DataView): Wmb2Mesh {
  const vertexCount = view.getUint32(8, true);
  const batchCount = view.getUint32(12, true);
  const verticesOffset = WMB2_HEADER_BYTES + batchCount * WMB2_BATCH_BYTES;
  const expectedSize = verticesOffset + vertexCount * WMB2_VERTEX_BYTES;
  if (view.byteLength !== expectedSize) {
    throw new FormatError(FORMAT, "invalid-field", `length ${view.byteLength}, expected ${expectedSize}`);
  }

  const batches: Wmb2Batch[] = [];
  for (let i = 0; i < batchCount; i += 1) {
    batches.push(readBatchV2(view, WMB2_HEADER_BYTES + i * WMB2_BATCH_BYTES, vertexCount));
  }

  const unpacked = unpackVertices(view, verticesOffset, vertexCount);
  return {
    version: WMB2_VERSION,
    vertexCount,
    batches,
    positions: unpacked.positions,
    uvs: unpacked.uvs,
    normals: unpacked.normals,
    colors: unpacked.colors,
  };
}

/**
 * Decodes a `WMB2` version 3 tile with meshopt-compressed vertex and index streams.
 *
 * @param view - Source view with verified magic and version 3.
 * @returns The decoded tile.
 * @throws {FormatError} When headers, flags, batches, or compressed streams are invalid.
 */
function parseWmb2V3(view: DataView): Wmb2Mesh {
  const vertexCount = view.getUint32(8, true);
  const batchCount = view.getUint32(12, true);

  if (vertexCount === 0) {
    if (batchCount !== 0 || view.byteLength !== WMB2_HEADER_BYTES) {
      throw new FormatError(
        FORMAT,
        "invalid-field",
        `empty v3 tile must have 0 batches and ${WMB2_HEADER_BYTES} bytes, got ${batchCount} batches and ${view.byteLength} bytes`,
        12,
      );
    }
    return {
      version: WMB2_VERSION_V3,
      vertexCount: 0,
      batches: [],
      positions: new Float32Array(0),
      uvs: new Float32Array(0),
      normals: new Float32Array(0),
      colors: new Uint8Array(0),
      indices: new Uint32Array(0),
      usesKtx2Textures: false,
    };
  }

  const batchTableOffset = WMB2_HEADER_BYTES + WMB2_V3_EXT_HEADER_BYTES;
  if (view.byteLength < batchTableOffset) {
    throw new FormatError(
      FORMAT,
      "truncated",
      `need ${batchTableOffset} bytes for v3 header, got ${view.byteLength}`,
      16,
    );
  }

  const indexCount = view.getUint32(16, true);
  const vertexStreamBytes = view.getUint32(20, true);
  const indexStreamBytes = view.getUint32(24, true);
  const flags = view.getUint32(28, true);

  if (indexCount % 3 !== 0) {
    throw new FormatError(FORMAT, "invalid-field", `v3 indexCount must be a multiple of 3, got ${indexCount}`, 16);
  }
  if ((flags & ~WMB2_FLAG_KTX2_TEXTURES) !== 0) {
    throw new FormatError(FORMAT, "invalid-field", `v3 reserved flag bits must be 0, got 0x${flags.toString(16)}`, 28);
  }

  const streamsOffset = batchTableOffset + batchCount * WMB2_BATCH_BYTES;
  const expectedSize = streamsOffset + vertexStreamBytes + indexStreamBytes;
  if (view.byteLength < expectedSize) {
    throw new FormatError(FORMAT, "truncated", `length ${view.byteLength}, expected ${expectedSize}`);
  }
  if (view.byteLength !== expectedSize) {
    throw new FormatError(FORMAT, "invalid-field", `length ${view.byteLength}, expected ${expectedSize}`);
  }

  const batches: Wmb2Batch[] = [];
  for (let i = 0; i < batchCount; i += 1) {
    batches.push(readBatchV3(view, batchTableOffset + i * WMB2_BATCH_BYTES, indexCount));
  }

  const vertexStream = new Uint8Array(view.buffer, view.byteOffset + streamsOffset, vertexStreamBytes);
  const indexStream = new Uint8Array(
    view.buffer,
    view.byteOffset + streamsOffset + vertexStreamBytes,
    indexStreamBytes,
  );

  const rawVertices = decodeVertexBuffer(vertexStream, vertexCount, WMB2_VERTEX_BYTES);
  const indices = decodeIndexBuffer(indexStream, indexCount);
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i] ?? 0;
    if (idx >= vertexCount) {
      throw new FormatError(
        FORMAT,
        "invalid-field",
        `decoded index ${idx} out of vertexCount ${vertexCount}`,
        streamsOffset + vertexStreamBytes,
      );
    }
  }

  const vertexView = new DataView(rawVertices.buffer, rawVertices.byteOffset, rawVertices.byteLength);
  const unpacked = unpackVertices(vertexView, 0, vertexCount);

  return {
    version: WMB2_VERSION_V3,
    vertexCount,
    batches,
    positions: unpacked.positions,
    uvs: unpacked.uvs,
    normals: unpacked.normals,
    colors: unpacked.colors,
    indices,
    usesKtx2Textures: (flags & WMB2_FLAG_KTX2_TEXTURES) !== 0,
  };
}

/**
 * Unpacks interleaved 28-byte WMB2 vertex records into separate typed arrays.
 *
 * @param view - DataView containing raw interleaved 28-byte vertices.
 * @param baseOffset - Byte offset of vertex 0 in `view`.
 * @param vertexCount - Number of vertices to unpack.
 * @returns Separate `positions`, `uvs`, `normals`, and `colors` arrays.
 */
function unpackVertices(
  view: DataView,
  baseOffset: number,
  vertexCount: number,
): {
  readonly positions: Float32Array;
  readonly uvs: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Uint8Array;
} {
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Uint8Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i += 1) {
    const at = baseOffset + i * WMB2_VERTEX_BYTES;
    positions[i * 3] = view.getFloat32(at, true);
    positions[i * 3 + 1] = view.getFloat32(at + 4, true);
    positions[i * 3 + 2] = view.getFloat32(at + 8, true);
    uvs[i * 2] = view.getFloat32(at + 12, true);
    uvs[i * 2 + 1] = view.getFloat32(at + 16, true);
    normals[i * 3] = view.getInt8(at + 20) / 127;
    normals[i * 3 + 1] = view.getInt8(at + 21) / 127;
    normals[i * 3 + 2] = view.getInt8(at + 22) / 127;
    colors[i * 3] = view.getUint8(at + 24);
    colors[i * 3 + 1] = view.getUint8(at + 25);
    colors[i * 3 + 2] = view.getUint8(at + 26);
  }
  return { positions, uvs, normals, colors };
}

/**
 * Reads and validates one version 2 batch entry.
 *
 * @param view - Source view.
 * @param offset - Offset of the entry.
 * @param vertexCount - Number of vertices in the tile.
 * @returns The batch.
 * @throws {FormatError} When the batch is empty, not a triangle list, or runs past the vertex count.
 */
function readBatchV2(view: DataView, offset: number, vertexCount: number): Wmb2Batch {
  const raw = view.getUint32(offset, true);
  const firstVertex = view.getUint32(offset + 4, true);
  const count = view.getUint32(offset + 8, true);
  if (count === 0 || count % 3 !== 0) {
    throw new FormatError(FORMAT, "invalid-field", "batch vertex count must be a positive multiple of 3", offset + 8);
  }
  if (firstVertex + count > vertexCount) {
    throw new FormatError(FORMAT, "invalid-field", "batch exceeds the vertex count", offset + 4);
  }
  return {
    textureFdid: (raw & ~WMB2_FOLIAGE_FLAG) >>> 0,
    foliage: (raw & WMB2_FOLIAGE_FLAG) !== 0,
    firstVertex,
    vertexCount: count,
  };
}

/**
 * Reads and validates one version 3 batch entry.
 *
 * @param view - Source view.
 * @param offset - Offset of the entry.
 * @param totalIndexCount - Total number of indices in the tile.
 * @returns The batch.
 * @throws {FormatError} When `firstIndex` or `indexCount` is not a valid triangle range within `totalIndexCount`.
 */
function readBatchV3(view: DataView, offset: number, totalIndexCount: number): Wmb2Batch {
  const raw = view.getUint32(offset, true);
  const firstIndex = view.getUint32(offset + 4, true);
  const indexCount = view.getUint32(offset + 8, true);
  if (firstIndex % 3 !== 0) {
    throw new FormatError(FORMAT, "invalid-field", "batch firstIndex must be a multiple of 3", offset + 4);
  }
  if (indexCount === 0 || indexCount % 3 !== 0) {
    throw new FormatError(FORMAT, "invalid-field", "batch indexCount must be a positive multiple of 3", offset + 8);
  }
  if (firstIndex + indexCount > totalIndexCount) {
    throw new FormatError(FORMAT, "invalid-field", "batch exceeds the index count", offset + 4);
  }
  return {
    textureFdid: (raw & ~WMB2_FOLIAGE_FLAG) >>> 0,
    foliage: (raw & WMB2_FOLIAGE_FLAG) !== 0,
    firstVertex: firstIndex,
    vertexCount: indexCount,
    firstIndex,
    indexCount,
  };
}
