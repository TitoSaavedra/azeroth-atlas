/**
 * Decoder for `WMSH` version 1, the near-camera foliage mesh (`/tiles/foliage/species/{index}.wmesh`).
 *
 * Layout (little-endian):
 *
 * | Offset | Size | Field |
 * |---|---|---|
 * | 0 | 4 | magic `WMSH` |
 * | 4 | 2 | version (`1`) |
 * | 6 | 2 | flags: bit 0 `INDEX_U32`, bit 1 `ATLAS_CELL_UV` |
 * | 8 | 4 | vertex count |
 * | 12 | 4 | index count |
 * | 16 | 4 | half extent in yards (float32) |
 * | 20 | 4 | centre height in yards (float32) |
 * | 24 | 4 | height in yards (float32) |
 * | 28 | 4 | atlas grid size, `2..4`, used with `ATLAS_CELL_UV` |
 *
 * Vertex (28 bytes): `float32 x, y, z`, `float32 u, v`, `int8 nx, ny, nz`, `uint8 ao`, `uint8 r, g, b, a`. The alpha
 * channel holds the atlas cell index when `ATLAS_CELL_UV` is set. Indices are `uint16`, or `uint32` with `INDEX_U32`.
 *
 * This module is pure. Its checks match the Python importer (`importer/src/wowmap_import/foliage_mesh.py`).
 */

import { type BinaryInput, toDataView } from "./binary.js";
import { FormatError } from "./format-error.js";

/** Format name used in errors. */
const FORMAT = "WMSH";

/** Header size in bytes. */
export const WMSH_HEADER_BYTES = 32;

/** Vertex size in bytes. */
export const WMSH_VERTEX_BYTES = 28;

/** Flag: indices are `uint32`. */
export const WMSH_FLAG_INDEX_U32 = 1;

/** Flag: the alpha channel holds an atlas cell index and the header carries the grid size. */
export const WMSH_FLAG_ATLAS_CELL_UV = 2;

/** Flags this decoder understands. */
const SUPPORTED_FLAGS = WMSH_FLAG_INDEX_U32 | WMSH_FLAG_ATLAS_CELL_UV;

/** A decoded near-camera mesh. Arrays are copies, so they do not alias the input buffer. */
export interface WmshMesh {
  /** Format version, always `1`. */
  readonly version: number;
  /** Half extent of the tree bounding box in yards. */
  readonly halfExtentYards: number;
  /** Centre height of the bounding box in yards. */
  readonly centerZYards: number;
  /** Height of the tree in yards. */
  readonly heightYards: number;
  /** Atlas grid size, `1` when the mesh has no atlas cells. */
  readonly atlasGrid: number;
  /** `true` when the alpha channel of `colors` holds an atlas cell index. */
  readonly atlasCellUv: boolean;
  /** Index width of the stored mesh. */
  readonly indexFormat: "uint16" | "uint32";
  /** Vertex positions, `3` floats per vertex, in yards relative to the tree origin. */
  readonly positions: Float32Array;
  /** Texture coordinates, `2` floats per vertex. */
  readonly uvs: Float32Array;
  /** Normals, `3` floats per vertex, `int8 / 127`. */
  readonly normals: Float32Array;
  /** Ambient occlusion, `1` float per vertex, `uint8 / 255`. */
  readonly ambientOcclusion: Float32Array;
  /** Colours, `4` bytes per vertex: `r, g, b, a`. */
  readonly colors: Uint8Array;
  /** Triangle indices, three per triangle. */
  readonly indices: Uint16Array | Uint32Array;
}

/**
 * Decodes and validates a `WMSH` version 1 payload.
 *
 * @param input - Payload bytes. The result copies what it needs.
 * @returns The decoded mesh.
 * @throws {FormatError} With code `bad-magic`, `unsupported-version`, `unsupported-feature`, `truncated` or
 * `invalid-field` when the data does not match the format.
 */
export function parseWmsh(input: BinaryInput): WmshMesh {
  const view = toDataView(input);
  if (view.byteLength < WMSH_HEADER_BYTES) {
    throw new FormatError(FORMAT, "truncated", `need ${WMSH_HEADER_BYTES} bytes, got ${view.byteLength}`, 0);
  }
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  if (magic !== "WMSH") {
    throw new FormatError(FORMAT, "bad-magic", `invalid magic "${magic}"`, 0);
  }
  const version = view.getUint16(4, true);
  if (version !== 1) {
    throw new FormatError(FORMAT, "unsupported-version", `version ${version}, expected 1`, 4);
  }
  const flags = view.getUint16(6, true);
  if ((flags & ~SUPPORTED_FLAGS) !== 0) {
    throw new FormatError(FORMAT, "unsupported-feature", `flags 0x${flags.toString(16)} are not supported`, 6);
  }
  const vertexCount = view.getUint32(8, true);
  const indexCount = view.getUint32(12, true);
  const halfExtentYards = view.getFloat32(16, true);
  const centerZYards = view.getFloat32(20, true);
  const heightYards = view.getFloat32(24, true);
  const gridField = view.getUint32(28, true);

  const atlasCellUv = (flags & WMSH_FLAG_ATLAS_CELL_UV) !== 0;
  let atlasGrid = 1;
  if (atlasCellUv) {
    if (gridField < 2 || gridField > 4) {
      throw new FormatError(FORMAT, "invalid-field", `atlas grid ${gridField} is outside 2..4`, 28);
    }
    atlasGrid = gridField;
  }

  const useU32 = (flags & WMSH_FLAG_INDEX_U32) !== 0;
  if (!useU32 && vertexCount > 0xffff) {
    throw new FormatError(FORMAT, "invalid-field", "vertex count exceeds uint16 indices without INDEX_U32", 8);
  }
  const indexStride = useU32 ? 4 : 2;
  const expectedSize = WMSH_HEADER_BYTES + vertexCount * WMSH_VERTEX_BYTES + indexCount * indexStride;
  if (view.byteLength !== expectedSize) {
    throw new FormatError(FORMAT, "invalid-field", `length ${view.byteLength}, expected ${expectedSize}`);
  }

  const vertexOffset = WMSH_HEADER_BYTES;
  const indexOffset = vertexOffset + vertexCount * WMSH_VERTEX_BYTES;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const normals = new Float32Array(vertexCount * 3);
  const ambientOcclusion = new Float32Array(vertexCount);
  const colors = new Uint8Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    const at = vertexOffset + i * WMSH_VERTEX_BYTES;
    positions[i * 3] = view.getFloat32(at, true);
    positions[i * 3 + 1] = view.getFloat32(at + 4, true);
    positions[i * 3 + 2] = view.getFloat32(at + 8, true);
    uvs[i * 2] = view.getFloat32(at + 12, true);
    uvs[i * 2 + 1] = view.getFloat32(at + 16, true);
    normals[i * 3] = view.getInt8(at + 20) / 127;
    normals[i * 3 + 1] = view.getInt8(at + 21) / 127;
    normals[i * 3 + 2] = view.getInt8(at + 22) / 127;
    ambientOcclusion[i] = view.getUint8(at + 23) / 255;
    colors[i * 4] = view.getUint8(at + 24);
    colors[i * 4 + 1] = view.getUint8(at + 25);
    colors[i * 4 + 2] = view.getUint8(at + 26);
    colors[i * 4 + 3] = view.getUint8(at + 27);
  }

  const indices = readIndices(view, indexOffset, indexCount, useU32, vertexCount);
  return {
    version,
    halfExtentYards,
    centerZYards,
    heightYards,
    atlasGrid,
    atlasCellUv,
    indexFormat: useU32 ? "uint32" : "uint16",
    positions,
    uvs,
    normals,
    ambientOcclusion,
    colors,
    indices,
  };
}

/**
 * Reads the index buffer and checks that every index names a vertex.
 *
 * @param view - Source view.
 * @param offset - Offset of the first index.
 * @param count - Number of indices.
 * @param useU32 - `true` for `uint32` indices, `false` for `uint16`.
 * @param vertexCount - Number of vertices in the mesh.
 * @returns A copy of the indices.
 * @throws {FormatError} When an index is not below the vertex count.
 */
function readIndices(
  view: DataView,
  offset: number,
  count: number,
  useU32: boolean,
  vertexCount: number,
): Uint16Array | Uint32Array {
  const indices = useU32 ? new Uint32Array(count) : new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    const value = useU32 ? view.getUint32(offset + i * 4, true) : view.getUint16(offset + i * 2, true);
    if (value >= vertexCount) {
      throw new FormatError(FORMAT, "invalid-field", `index ${value} exceeds the vertex count ${vertexCount}`, offset);
    }
    indices[i] = value;
  }
  return indices;
}
