/**
 * Binary `WMSH` v1 near-camera foliage mesh parser for the viewer.
 *
 * Kept free of MapLibre and WebGL so the binary contract can be unit-tested in Node.
 */

/** Four-byte magic header of a `WMSH` near-camera foliage mesh. */
export const WMSH_MAGIC = "WMSH";

/** Current `WMSH` binary contract version. */
export const WMSH_VERSION = 1;

/** Header flag indicating 32-bit unsigned indices instead of 16-bit. */
export const WMSH_FLAG_INDEX_U32 = 1;

/** Header flag indicating tiled atlas wrapping (`atlasGrid >= 2`) with cell index in vertex alpha. */
export const WMSH_FLAG_ATLAS_CELL_UV = 2;

/** Bitmask of recognized `WMSH` header flags. */
const WMSH_SUPPORTED_FLAGS = WMSH_FLAG_INDEX_U32 | WMSH_FLAG_ATLAS_CELL_UV;

/** Byte length of the `WMSH` header. */
export const WMSH_HEADER_SIZE = 32;

/** Byte length of one packed `WMSH` vertex (`pos3f + uv2f + norm3b + ao1ub + rgba4ub`). */
export const WMSH_VERTEX_SIZE = 28;

/** Decoded `WMSH` v1 near-camera foliage mesh ready for WebGL2 upload. */
export interface ParsedFoliageMesh {
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly indexIsU32: boolean;
  readonly halfExtentYards: number;
  readonly centerZYards: number;
  readonly heightYards: number;
  /** Number of sub-textures per atlas side (`1` for single-texture repeat, `2..4` for tiled atlases). */
  readonly atlasGrid: number;
  /** Interleaved `vertexCount * 28` bytes ready for `gl.bufferData`. */
  readonly vertices: Uint8Array;
  readonly indices: Uint16Array | Uint32Array;
}

/**
 * Decode and strictly validate a `WMSH` v1 binary mesh buffer.
 *
 * @param buffer - Raw `.wmesh` bytes.
 * @returns Parsed mesh metadata, interleaved vertex bytes, and typed index array.
 * @throws Error when the magic, version, flags, byte length, or index bounds are invalid.
 */
export function parseWmesh(buffer: ArrayBuffer): ParsedFoliageMesh {
  if (buffer.byteLength < WMSH_HEADER_SIZE) {
    throw new Error(`WMSH payload needs at least ${WMSH_HEADER_SIZE} bytes, got ${buffer.byteLength}`);
  }
  const view = new DataView(buffer);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== WMSH_MAGIC) {
    throw new Error(`invalid WMSH magic: ${JSON.stringify(magic)}`);
  }
  const version = view.getUint16(4, true);
  if (version !== WMSH_VERSION) {
    throw new Error(`unsupported WMSH version ${version}`);
  }
  const flags = view.getUint16(6, true);
  if ((flags & ~WMSH_SUPPORTED_FLAGS) !== 0) {
    throw new Error(`unsupported WMSH flags 0x${flags.toString(16)}`);
  }

  const indexIsU32 = (flags & WMSH_FLAG_INDEX_U32) !== 0;
  const hasAtlasCells = (flags & WMSH_FLAG_ATLAS_CELL_UV) !== 0;
  const vertexCount = view.getUint32(8, true);
  const indexCount = view.getUint32(12, true);
  if (!indexIsU32 && vertexCount > 0xffff) {
    throw new Error(`WMSH vertexCount ${vertexCount} exceeds uint16 range without WMSH_FLAG_INDEX_U32`);
  }

  const halfExtentYards = view.getFloat32(16, true);
  const centerZYards = view.getFloat32(20, true);
  const heightYards = view.getFloat32(24, true);
  const atlasGridRaw = view.getUint32(28, true);
  let atlasGrid = 1;
  if (hasAtlasCells) {
    if (atlasGridRaw < 2 || atlasGridRaw > 4) {
      throw new Error(`invalid WMSH atlasGrid ${atlasGridRaw} for WMSH_FLAG_ATLAS_CELL_UV`);
    }
    atlasGrid = atlasGridRaw;
  }

  const indexStride = indexIsU32 ? 4 : 2;
  const vertexBytesLen = vertexCount * WMSH_VERTEX_SIZE;
  const indexBytesLen = indexCount * indexStride;
  const expectedBytes = WMSH_HEADER_SIZE + vertexBytesLen + indexBytesLen;
  if (buffer.byteLength !== expectedBytes) {
    throw new Error(`WMSH byte length mismatch: expected ${expectedBytes}, got ${buffer.byteLength}`);
  }

  const vertices = new Uint8Array(buffer, WMSH_HEADER_SIZE, vertexBytesLen);
  const indexOffset = WMSH_HEADER_SIZE + vertexBytesLen;
  const indices = indexIsU32
    ? new Uint32Array(buffer, indexOffset, indexCount)
    : new Uint16Array(buffer, indexOffset, indexCount);

  for (let i = 0; i < indexCount; i += 1) {
    const idx = indices[i]!;
    if (idx >= vertexCount) {
      throw new Error(`WMSH index ${idx} at position ${i} exceeds vertexCount ${vertexCount}`);
    }
  }

  return {
    vertexCount,
    indexCount,
    indexIsU32,
    halfExtentYards,
    centerZYards,
    heightYards,
    atlasGrid,
    vertices,
    indices,
  };
}
