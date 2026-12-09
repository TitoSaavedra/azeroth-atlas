/**
 * Decoder for `WMB2` version 2, the building mesh tile (`/tiles/3d/{wx}_{wy}.wmb` and the 4 x 4 chunks).
 *
 * Layout (little-endian):
 *
 * | Offset | Size | Field |
 * |---|---|---|
 * | 0 | 4 | magic `WMB2` |
 * | 4 | 4 | version (`2`) |
 * | 8 | 4 | vertex count |
 * | 12 | 4 | batch count |
 *
 * Batch table, 12 bytes per batch: `uint32 textureFdid`, `uint32 firstVertex`, `uint32 vertexCount` (a multiple of 3).
 * Bit 31 of `textureFdid` marks a foliage batch (`WMB_BATCH_FLAG_FOLIAGE` in the importer); `0` in the low bits means
 * an untextured batch with the per-vertex colour.
 *
 * Vertices follow the batch table, 28 bytes each: `float32 x_norm, y_norm` (world position divided by the world extent),
 * `float32 z_yards`, `float32 u, v`, `int8 nx, ny, nz`, `int8 pad`, `uint8 r, g, b`, `uint8 pad`.
 *
 * Version 3 (meshopt-compressed streams, `design.md` section 13) is not decoded yet. It is rejected with
 * `unsupported-version` until the importer writer lands (task A6). A version field the decoder does not know is never
 * guessed.
 *
 * This module is pure. An empty tile (`0` vertices, `0` batches) is accepted; the importer writes it for empty cells.
 */

import { type BinaryInput, toDataView } from "./binary.js";
import { FormatError } from "./format-error.js";

/** Format name used in errors. */
const FORMAT = "WMB2";

/** Header size in bytes. */
export const WMB2_HEADER_BYTES = 16;

/** Batch entry size in bytes. */
export const WMB2_BATCH_BYTES = 12;

/** Vertex size in bytes. */
export const WMB2_VERTEX_BYTES = 28;

/** The only version this decoder accepts. */
export const WMB2_VERSION = 2;

/** Bit 31 of a batch texture field: foliage batch. */
export const WMB2_FOLIAGE_FLAG = 0x80000000;

/** One batch of the tile: a run of vertices that share a texture. */
export interface Wmb2Batch {
  /** Texture FileDataID, `0` for untextured. Bit 31 (the foliage flag) is removed. */
  readonly textureFdid: number;
  /** `true` when bit 31 of the stored texture field marks a foliage batch. */
  readonly foliage: boolean;
  /** Index of the first vertex of the batch. */
  readonly firstVertex: number;
  /** Number of vertices in the batch, a multiple of 3. */
  readonly vertexCount: number;
}

/** A decoded `WMB2` version 2 tile. Arrays are copies. */
export interface Wmb2Mesh {
  /** Format version, always `2`. */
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
}

/**
 * Decodes and validates a `WMB2` version 2 tile.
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
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  if (magic !== "WMB2") {
    throw new FormatError(FORMAT, "bad-magic", `invalid magic "${magic}"`, 0);
  }
  const version = view.getUint32(4, true);
  if (version !== WMB2_VERSION) {
    throw new FormatError(FORMAT, "unsupported-version", `version ${version}, this decoder reads ${WMB2_VERSION}`, 4);
  }
  const vertexCount = view.getUint32(8, true);
  const batchCount = view.getUint32(12, true);
  const verticesOffset = WMB2_HEADER_BYTES + batchCount * WMB2_BATCH_BYTES;
  const expectedSize = verticesOffset + vertexCount * WMB2_VERTEX_BYTES;
  if (view.byteLength !== expectedSize) {
    throw new FormatError(FORMAT, "invalid-field", `length ${view.byteLength}, expected ${expectedSize}`);
  }

  const batches: Wmb2Batch[] = [];
  for (let i = 0; i < batchCount; i++) {
    batches.push(readBatch(view, WMB2_HEADER_BYTES + i * WMB2_BATCH_BYTES, vertexCount));
  }

  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Uint8Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    const at = verticesOffset + i * WMB2_VERTEX_BYTES;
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

  return { version, vertexCount, batches, positions, uvs, normals, colors };
}

/**
 * Reads and validates one batch entry.
 *
 * @param view - Source view.
 * @param offset - Offset of the entry.
 * @param vertexCount - Number of vertices in the tile.
 * @returns The batch.
 * @throws {FormatError} When the batch is empty, not a triangle list, or runs past the vertex count.
 */
function readBatch(view: DataView, offset: number, vertexCount: number): Wmb2Batch {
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
