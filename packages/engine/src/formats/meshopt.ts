/**
 * Pure zero-dependency implementation of the standard meshoptimizer v0 vertex buffer codec (header `0xa0`) and
 * v1 index buffer codec (header `0xe1`).
 *
 * This module is pure: no WebGPU, DOM, `self`, `navigator` or `performance` globals.
 */

import { FormatError } from "./format-error.js";

/** Format name used in errors. */
const FORMAT = "meshopt";

/** Vertex buffer codec header nibble (`0xa0`). */
export const MESHOPT_VERTEX_HEADER = 0xa0;

/** Vertex buffer codec version supported by this module (`0`). */
export const MESHOPT_VERTEX_VERSION = 0;

/** Index buffer codec header nibble (`0xe0`). */
export const MESHOPT_INDEX_HEADER = 0xe0;

/** Index buffer codec version supported by this module (`1`). */
export const MESHOPT_INDEX_VERSION = 1;

/** Number of bytes per vertex-channel compression group. */
const BYTE_GROUP_SIZE = 16;

/** Target uncompressed bytes per vertex block. */
const VERTEX_BLOCK_SIZE_BYTES = 8192;

/** Maximum vertices per vertex block. */
const VERTEX_BLOCK_MAX_SIZE = 256;

/** Size of the index codec auxiliary lookup table stored at the end of the stream. */
const CODEAUX_TABLE_SIZE = 16;

/** Size of the vertex and edge FIFOs in the index codec. */
const FIFO_SIZE = 16;

/** Default auxiliary encoding table matching `meshoptimizer` `kCodeAuxEncodingTable`. */
const DEFAULT_CODEAUX_TABLE: readonly number[] = [
  0x00, 0x76, 0x87, 0x56, 0x67, 0x78, 0xa9, 0x86, 0x65, 0x89, 0x68, 0x98, 0x01, 0x69, 0x00, 0x00,
];

/**
 * Computes the vertex block size used by the meshoptimizer v0 vertex codec.
 *
 * @param vertexSize - Vertex stride in bytes (multiple of 4 in `4..256`).
 * @returns Number of vertices per block (a multiple of 16, at most 256).
 * @throws {FormatError} With code `invalid-field` when `vertexSize` is out of range or not a multiple of 4.
 */
export function getVertexBlockSize(vertexSize: number): number {
  if (!Number.isInteger(vertexSize) || vertexSize < 4 || vertexSize > 256 || vertexSize % 4 !== 0) {
    throw new FormatError(FORMAT, "invalid-field", `vertexSize must be a multiple of 4 in 4..256, got ${vertexSize}`);
  }
  const result = Math.floor(VERTEX_BLOCK_SIZE_BYTES / vertexSize) & ~(BYTE_GROUP_SIZE - 1);
  return result < VERTEX_BLOCK_MAX_SIZE ? result : VERTEX_BLOCK_MAX_SIZE;
}

/**
 * Encodes a signed 8-bit delta using zigzag encoding.
 *
 * @param delta - Unsigned 8-bit wrapping delta (`(cur - prev) & 0xff`).
 * @returns Zigzag-encoded byte.
 */
function zigzag8(delta: number): number {
  const signed = (delta << 24) >> 24;
  return ((signed << 1) ^ (signed >> 7)) & 0xff;
}

/**
 * Decodes a zigzag-encoded byte back to a signed 8-bit delta (masked to `0..255`).
 *
 * @param value - Zigzag-encoded byte.
 * @returns Wrapping 8-bit delta.
 */
function unzigzag8(value: number): number {
  return ((value >>> 1) ^ -(value & 1)) & 0xff;
}

/**
 * Encodes a vertex buffer using the standard meshoptimizer v0 vertex codec (`0xa0`).
 *
 * @param vertices - Raw interleaved vertex bytes (`vertexCount * vertexSize`).
 * @param vertexCount - Number of vertices.
 * @param vertexSize - Vertex stride in bytes (multiple of 4 in `4..256`).
 * @returns Compressed byte stream.
 * @throws {FormatError} With code `invalid-field` when arguments or buffer lengths are invalid.
 */
export function encodeVertexBuffer(vertices: Uint8Array, vertexCount: number, vertexSize: number): Uint8Array {
  const blockMax = getVertexBlockSize(vertexSize);
  if (!Number.isInteger(vertexCount) || vertexCount < 0) {
    throw new FormatError(FORMAT, "invalid-field", `vertexCount must be a non-negative integer, got ${vertexCount}`);
  }
  const expectedLength = vertexCount * vertexSize;
  if (vertices.byteLength !== expectedLength) {
    throw new FormatError(
      FORMAT,
      "invalid-field",
      `vertex buffer length ${vertices.byteLength} does not match ${vertexCount} * ${vertexSize}`,
    );
  }

  const chunks: number[] = [MESHOPT_VERTEX_HEADER | MESHOPT_VERTEX_VERSION];
  const firstVertex = new Uint8Array(vertexSize);
  if (vertexCount > 0) {
    firstVertex.set(vertices.subarray(0, vertexSize));
  }
  const lastVertex = new Uint8Array(firstVertex);
  const channelBuf = new Uint8Array(VERTEX_BLOCK_MAX_SIZE);

  for (let offset = 0; offset < vertexCount; offset += blockMax) {
    const blockSize = Math.min(vertexCount - offset, blockMax);
    const alignedSize = (blockSize + BYTE_GROUP_SIZE - 1) & ~(BYTE_GROUP_SIZE - 1);
    const groupCount = alignedSize >>> 4;
    const headerSize = (groupCount + 3) >>> 2;

    for (let k = 0; k < vertexSize; k += 1) {
      let prev = lastVertex[k] ?? 0;
      for (let i = 0; i < blockSize; i += 1) {
        const cur = vertices[(offset + i) * vertexSize + k] ?? 0;
        const delta = (cur - prev) & 0xff;
        channelBuf[i] = zigzag8(delta);
        prev = cur;
      }
      for (let i = blockSize; i < alignedSize; i += 1) {
        channelBuf[i] = 0;
      }
      lastVertex[k] = prev;

      const headerStart = chunks.length;
      for (let h = 0; h < headerSize; h += 1) {
        chunks.push(0);
      }

      for (let g = 0; g < groupCount; g += 1) {
        const base = g * BYTE_GROUP_SIZE;
        let maxVal = 0;
        for (let i = 0; i < BYTE_GROUP_SIZE; i += 1) {
          const val = channelBuf[base + i] ?? 0;
          if (val > maxVal) {
            maxVal = val;
          }
        }

        let bitslog2 = 3;
        if (maxVal === 0) {
          bitslog2 = 0;
        } else if (maxVal <= 3) {
          bitslog2 = 1;
        } else if (maxVal <= 15) {
          bitslog2 = 2;
        }

        const headerByteIdx = headerStart + (g >>> 2);
        chunks[headerByteIdx] = (chunks[headerByteIdx] ?? 0) | (bitslog2 << ((g & 3) * 2));

        if (bitslog2 === 1) {
          for (let i = 0; i < BYTE_GROUP_SIZE; i += 4) {
            const b0 = (channelBuf[base + i] ?? 0) & 3;
            const b1 = (channelBuf[base + i + 1] ?? 0) & 3;
            const b2 = (channelBuf[base + i + 2] ?? 0) & 3;
            const b3 = (channelBuf[base + i + 3] ?? 0) & 3;
            chunks.push((b0 << 6) | (b1 << 4) | (b2 << 2) | b3);
          }
        } else if (bitslog2 === 2) {
          for (let i = 0; i < BYTE_GROUP_SIZE; i += 2) {
            const b0 = (channelBuf[base + i] ?? 0) & 15;
            const b1 = (channelBuf[base + i + 1] ?? 0) & 15;
            chunks.push((b0 << 4) | b1);
          }
        } else if (bitslog2 === 3) {
          for (let i = 0; i < BYTE_GROUP_SIZE; i += 1) {
            chunks.push(channelBuf[base + i] ?? 0);
          }
        }
      }
    }
  }

  for (let k = 0; k < vertexSize; k += 1) {
    chunks.push(firstVertex[k] ?? 0);
  }

  return new Uint8Array(chunks);
}

/**
 * Decodes a vertex buffer encoded with the standard meshoptimizer v0 vertex codec (`0xa0`).
 *
 * @param encoded - Compressed byte stream.
 * @param vertexCount - Expected number of vertices.
 * @param vertexSize - Vertex stride in bytes (multiple of 4 in `4..256`).
 * @returns Decoded raw vertex bytes (`vertexCount * vertexSize`).
 * @throws {FormatError} With code `truncated`, `bad-magic`, `unsupported-version` or `invalid-field` on invalid data.
 */
export function decodeVertexBuffer(encoded: Uint8Array, vertexCount: number, vertexSize: number): Uint8Array {
  const blockMax = getVertexBlockSize(vertexSize);
  if (!Number.isInteger(vertexCount) || vertexCount < 0) {
    throw new FormatError(FORMAT, "invalid-field", `vertexCount must be a non-negative integer, got ${vertexCount}`);
  }
  const minBytes = 1 + vertexSize;
  if (encoded.byteLength < minBytes) {
    throw new FormatError(FORMAT, "truncated", `need at least ${minBytes} bytes, got ${encoded.byteLength}`, 0);
  }

  const header = encoded[0] ?? 0;
  if ((header & 0xf0) !== MESHOPT_VERTEX_HEADER) {
    throw new FormatError(FORMAT, "bad-magic", `invalid vertex header 0x${header.toString(16)}`, 0);
  }
  const version = header & 0x0f;
  if (version !== MESHOPT_VERTEX_VERSION) {
    throw new FormatError(FORMAT, "unsupported-version", `unsupported vertex codec version ${version}`, 0);
  }

  const dataEnd = encoded.byteLength - vertexSize;
  const lastVertex = new Uint8Array(vertexSize);
  for (let k = 0; k < vertexSize; k += 1) {
    lastVertex[k] = encoded[dataEnd + k] ?? 0;
  }

  const output = new Uint8Array(vertexCount * vertexSize);
  const channelBuf = new Uint8Array(VERTEX_BLOCK_MAX_SIZE);
  let pos = 1;

  for (let offset = 0; offset < vertexCount; offset += blockMax) {
    const blockSize = Math.min(vertexCount - offset, blockMax);
    const alignedSize = (blockSize + BYTE_GROUP_SIZE - 1) & ~(BYTE_GROUP_SIZE - 1);
    const groupCount = alignedSize >>> 4;
    const headerSize = (groupCount + 3) >>> 2;

    for (let k = 0; k < vertexSize; k += 1) {
      if (pos + headerSize > dataEnd) {
        throw new FormatError(FORMAT, "truncated", "truncated vertex channel header", pos);
      }
      const headerStart = pos;
      pos += headerSize;

      for (let g = 0; g < groupCount; g += 1) {
        const headerByte = encoded[headerStart + (g >>> 2)] ?? 0;
        const bitslog2 = (headerByte >>> ((g & 3) * 2)) & 3;
        const base = g * BYTE_GROUP_SIZE;

        if (bitslog2 === 0) {
          channelBuf.fill(0, base, base + BYTE_GROUP_SIZE);
        } else if (bitslog2 === 1) {
          if (pos + 4 > dataEnd) {
            throw new FormatError(FORMAT, "truncated", "truncated 2-bit vertex group", pos);
          }
          for (let i = 0; i < BYTE_GROUP_SIZE; i += 4) {
            const byte = encoded[pos] ?? 0;
            pos += 1;
            channelBuf[base + i] = (byte >>> 6) & 3;
            channelBuf[base + i + 1] = (byte >>> 4) & 3;
            channelBuf[base + i + 2] = (byte >>> 2) & 3;
            channelBuf[base + i + 3] = byte & 3;
          }
        } else if (bitslog2 === 2) {
          if (pos + 8 > dataEnd) {
            throw new FormatError(FORMAT, "truncated", "truncated 4-bit vertex group", pos);
          }
          for (let i = 0; i < BYTE_GROUP_SIZE; i += 2) {
            const byte = encoded[pos] ?? 0;
            pos += 1;
            channelBuf[base + i] = (byte >>> 4) & 15;
            channelBuf[base + i + 1] = byte & 15;
          }
        } else {
          if (pos + BYTE_GROUP_SIZE > dataEnd) {
            throw new FormatError(FORMAT, "truncated", "truncated 8-bit vertex group", pos);
          }
          for (let i = 0; i < BYTE_GROUP_SIZE; i += 1) {
            channelBuf[base + i] = encoded[pos] ?? 0;
            pos += 1;
          }
        }
      }

      let prev = lastVertex[k] ?? 0;
      for (let i = 0; i < blockSize; i += 1) {
        const delta = unzigzag8(channelBuf[i] ?? 0);
        prev = (prev + delta) & 0xff;
        output[(offset + i) * vertexSize + k] = prev;
      }
      lastVertex[k] = prev;
    }
  }

  if (pos !== dataEnd) {
    throw new FormatError(FORMAT, "invalid-field", `vertex stream ended at ${pos}, expected ${dataEnd}`, pos);
  }

  return output;
}

/**
 * Encodes an unsigned 32-bit integer as LEB128 varint into `out`.
 *
 * @param out - Destination byte array.
 * @param value - Unsigned 32-bit integer.
 */
function encodeVByte(out: number[], value: number): void {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v & 0x7f);
}

/**
 * Reads an unsigned 32-bit LEB128 varint from `encoded` starting at `state.pos`.
 *
 * @param encoded - Source byte buffer.
 * @param state - Mutable cursor state.
 * @param state.pos - Current byte offset, updated in place.
 * @param end - Exclusive upper bound in `encoded`.
 * @returns Decoded unsigned 32-bit integer.
 * @throws {FormatError} With code `truncated` or `invalid-field` on truncated or overflowing varint.
 */
function decodeVByte(encoded: Uint8Array, state: { pos: number }, end: number): number {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (state.pos >= end) {
      throw new FormatError(FORMAT, "truncated", "truncated varint in index stream", state.pos);
    }
    const byte = encoded[state.pos] ?? 0;
    state.pos += 1;
    if (shift >= 32) {
      throw new FormatError(FORMAT, "invalid-field", "varint overflow in index stream", state.pos);
    }
    result = (result | ((byte & 0x7f) << shift)) >>> 0;
    if ((byte & 0x80) === 0) {
      return result;
    }
    shift += 7;
  }
}

/**
 * Encodes a signed delta from `last` as zigzag LEB128 into `out`.
 *
 * @param out - Destination byte array.
 * @param index - Current unsigned 32-bit vertex index.
 * @param last - Previous unsigned 32-bit vertex index.
 */
function encodeIndexDelta(out: number[], index: number, last: number): void {
  const diff = (index - last) | 0;
  const v = ((diff << 1) ^ (diff >> 31)) >>> 0;
  encodeVByte(out, v);
}

/**
 * Decodes a zigzag LEB128 delta relative to `last`.
 *
 * @param encoded - Source byte buffer.
 * @param state - Mutable cursor state.
 * @param state.pos - Current byte offset.
 * @param end - Exclusive upper bound in `encoded`.
 * @param last - Previous vertex index.
 * @returns Decoded unsigned 32-bit vertex index.
 * @throws {FormatError} When the varint is truncated or malformed.
 */
function decodeIndexDelta(encoded: Uint8Array, state: { pos: number }, end: number, last: number): number {
  const v = decodeVByte(encoded, state, end);
  const delta = (v & 1) !== 0 ? ~(v >>> 1) : v >>> 1;
  return (last + delta) >>> 0;
}

/**
 * Finds an edge `(a, b)` in the 16-entry edge FIFO.
 *
 * @param edgeA - First vertex array of the edge FIFO.
 * @param edgeB - Second vertex array of the edge FIFO.
 * @param offset - Current FIFO write offset.
 * @param a - First edge vertex.
 * @param b - Second edge vertex.
 * @returns Age index `0..15`, or `-1` when not found.
 */
function findEdgeFifo(edgeA: Uint32Array, edgeB: Uint32Array, offset: number, a: number, b: number): number {
  for (let i = 0; i < FIFO_SIZE; i += 1) {
    const idx = (offset - 1 - i) & 15;
    if (edgeA[idx] === a && edgeB[idx] === b) {
      return i;
    }
  }
  return -1;
}

/**
 * Finds a vertex `v` in the 16-entry vertex FIFO.
 *
 * @param fifo - Vertex FIFO ring buffer.
 * @param offset - Current FIFO write offset.
 * @param v - Vertex index to search for.
 * @returns Age index `0..15`, or `-1` when not found.
 */
function findVertexFifo(fifo: Uint32Array, offset: number, v: number): number {
  for (let i = 0; i < FIFO_SIZE; i += 1) {
    const idx = (offset - 1 - i) & 15;
    if (fifo[idx] === v) {
      return i;
    }
  }
  return -1;
}

/**
 * Encodes a triangle index buffer (`u32`) using the standard meshoptimizer v1 index codec (`0xe1`).
 *
 * @param indices - Triangle vertex indices (length must be a multiple of 3).
 * @param vertexCount - Number of vertices referenced by `indices`.
 * @returns Compressed byte stream.
 * @throws {FormatError} With code `invalid-field` when `indices.length` is not a multiple of 3 or an index is out of range.
 */
export function encodeIndexBuffer(indices: Uint32Array, vertexCount: number): Uint8Array {
  if (indices.length % 3 !== 0) {
    throw new FormatError(FORMAT, "invalid-field", `index count must be a multiple of 3, got ${indices.length}`);
  }
  if (!Number.isInteger(vertexCount) || vertexCount < 0) {
    throw new FormatError(FORMAT, "invalid-field", `vertexCount must be a non-negative integer, got ${vertexCount}`);
  }

  const triCount = indices.length / 3;
  const codes = new Uint8Array(triCount);
  const extra: number[] = [];

  const edgeA = new Uint32Array(FIFO_SIZE);
  const edgeB = new Uint32Array(FIFO_SIZE);
  const vertexFifo = new Uint32Array(FIFO_SIZE);
  edgeA.fill(0xffffffff);
  edgeB.fill(0xffffffff);
  vertexFifo.fill(0xffffffff);

  let edgeOffset = 0;
  let vertexOffset = 0;
  let next = 0;
  let last = 0;

  const pushVertex = (v: number): void => {
    vertexFifo[vertexOffset & 15] = v;
    vertexOffset += 1;
  };

  const pushEdge = (a: number, b: number): void => {
    const idx = edgeOffset & 15;
    edgeA[idx] = a;
    edgeB[idx] = b;
    edgeOffset += 1;
  };

  for (let t = 0; t < triCount; t += 1) {
    let a = indices[t * 3] ?? 0;
    let b = indices[t * 3 + 1] ?? 0;
    let c = indices[t * 3 + 2] ?? 0;
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) {
      throw new FormatError(FORMAT, "invalid-field", `triangle index out of vertexCount ${vertexCount}`);
    }

    // Rotate triangle so a matching FIFO edge lands in (a, b) when present.
    let fe = findEdgeFifo(edgeA, edgeB, edgeOffset, a, b);
    if (fe < 0 || fe >= 15) {
      const fe1 = findEdgeFifo(edgeA, edgeB, edgeOffset, b, c);
      if (fe1 >= 0 && fe1 < 15) {
        const tmp = a;
        a = b;
        b = c;
        c = tmp;
        fe = fe1;
      } else {
        const fe2 = findEdgeFifo(edgeA, edgeB, edgeOffset, c, a);
        if (fe2 >= 0 && fe2 < 15) {
          const tmp = c;
          c = b;
          b = a;
          a = tmp;
          fe = fe2;
        } else {
          fe = -1;
        }
      }
    }

    if (fe >= 0 && fe < 15) {
      let fec: number;
      if (c === next) {
        fec = 0;
        next += 1;
        pushVertex(c);
      } else {
        const fv = findVertexFifo(vertexFifo, vertexOffset, c);
        if (fv >= 1 && fv < 13) {
          fec = fv;
        } else if (c === (last + 1) >>> 0) {
          fec = 13;
          last = c;
          pushVertex(c);
        } else if (c === (last - 1) >>> 0) {
          fec = 14;
          last = c;
          pushVertex(c);
        } else {
          fec = 15;
          encodeIndexDelta(extra, c, last);
          last = c;
          pushVertex(c);
        }
      }
      codes[t] = (fe << 4) | fec;
      pushEdge(c, b);
      pushEdge(a, c);
    } else {
      // Rotate so `a === next` if possible.
      if (b === next) {
        const tmp = a;
        a = b;
        b = c;
        c = tmp;
      } else if (c === next) {
        const tmp = c;
        c = b;
        b = a;
        a = tmp;
      }

      const fea = a === next ? 0 : 15;
      if (fea === 0) {
        next += 1;
      }

      let feb: number;
      if (b === next) {
        feb = 0;
        next += 1;
      } else {
        const fv = findVertexFifo(vertexFifo, vertexOffset, b);
        if (fv >= 1 && fv < 15) {
          feb = fv;
        } else {
          feb = 15;
        }
      }

      let fec: number;
      if (c === next) {
        fec = 0;
        next += 1;
      } else {
        const fv = findVertexFifo(vertexFifo, vertexOffset, c);
        if (fv >= 1 && fv < 15) {
          fec = fv;
        } else {
          fec = 15;
        }
      }

      let codeaux = (feb << 4) | fec;
      let codeauxIdx = -1;
      if (fea === 0) {
        for (let i = 0; i < 14; i += 1) {
          if (DEFAULT_CODEAUX_TABLE[i] === codeaux) {
            codeauxIdx = i;
            break;
          }
        }
      }

      if (codeauxIdx >= 0) {
        codes[t] = 0xf0 | codeauxIdx;
      } else {
        codes[t] = fea === 0 ? 0xfe : 0xff;
        if (codeaux === 0) {
          // Avoid emitting 0x00 after 0xff (which resets `next = 0`): encode b and c as deltas instead.
          next -= 2;
          feb = 15;
          fec = 15;
          codeaux = 0xff;
        }
        extra.push(codeaux);
        if (fea === 15) {
          encodeIndexDelta(extra, a, last);
          last = a;
        }
        if (feb === 15) {
          encodeIndexDelta(extra, b, last);
          last = b;
        }
        if (fec === 15) {
          encodeIndexDelta(extra, c, last);
          last = c;
        }
      }

      pushVertex(a);
      if (feb === 0 || feb === 15) {
        pushVertex(b);
      }
      if (fec === 0 || fec === 15) {
        pushVertex(c);
      }
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
    }
  }

  const out = new Uint8Array(1 + triCount + extra.length + CODEAUX_TABLE_SIZE);
  out[0] = MESHOPT_INDEX_HEADER | MESHOPT_INDEX_VERSION;
  out.set(codes, 1);
  for (let i = 0; i < extra.length; i += 1) {
    out[1 + triCount + i] = extra[i] ?? 0;
  }
  const tableOffset = 1 + triCount + extra.length;
  for (let i = 0; i < CODEAUX_TABLE_SIZE; i += 1) {
    out[tableOffset + i] = DEFAULT_CODEAUX_TABLE[i] ?? 0;
  }
  return out;
}

/**
 * Decodes a triangle index buffer (`u32`) encoded with the standard meshoptimizer v1 index codec (`0xe1`).
 *
 * @param encoded - Compressed byte stream.
 * @param indexCount - Expected number of indices (multiple of 3).
 * @returns Decoded `Uint32Array` of triangle indices.
 * @throws {FormatError} With code `truncated`, `bad-magic`, `unsupported-version` or `invalid-field` on invalid data.
 */
export function decodeIndexBuffer(encoded: Uint8Array, indexCount: number): Uint32Array {
  if (!Number.isInteger(indexCount) || indexCount < 0 || indexCount % 3 !== 0) {
    throw new FormatError(
      FORMAT,
      "invalid-field",
      `indexCount must be a non-negative multiple of 3, got ${indexCount}`,
    );
  }
  const triCount = indexCount / 3;
  const minBytes = 1 + triCount + CODEAUX_TABLE_SIZE;
  if (encoded.byteLength < minBytes) {
    throw new FormatError(FORMAT, "truncated", `need at least ${minBytes} bytes, got ${encoded.byteLength}`, 0);
  }

  const header = encoded[0] ?? 0;
  if ((header & 0xf0) !== MESHOPT_INDEX_HEADER) {
    throw new FormatError(FORMAT, "bad-magic", `invalid index header 0x${header.toString(16)}`, 0);
  }
  const version = header & 0x0f;
  if (version !== MESHOPT_INDEX_VERSION) {
    throw new FormatError(FORMAT, "unsupported-version", `unsupported index codec version ${version}`, 0);
  }

  const dataEnd = encoded.byteLength - CODEAUX_TABLE_SIZE;
  const codeauxTableOffset = dataEnd;
  const state = { pos: 1 + triCount };

  const edgeA = new Uint32Array(FIFO_SIZE);
  const edgeB = new Uint32Array(FIFO_SIZE);
  const vertexFifo = new Uint32Array(FIFO_SIZE);
  let edgeOffset = 0;
  let vertexOffset = 0;
  let next = 0;
  let last = 0;

  const pushVertex = (v: number): void => {
    vertexFifo[vertexOffset & 15] = v;
    vertexOffset += 1;
  };

  const pushEdge = (a: number, b: number): void => {
    const idx = edgeOffset & 15;
    edgeA[idx] = a;
    edgeB[idx] = b;
    edgeOffset += 1;
  };

  const out = new Uint32Array(indexCount);
  const fecmax = 13;

  for (let t = 0; t < triCount; t += 1) {
    const code = encoded[1 + t] ?? 0;
    if (code < 0xf0) {
      const fe = code >>> 4;
      const edgeIdx = (edgeOffset - 1 - fe) & 15;
      const a = edgeA[edgeIdx] ?? 0;
      const b = edgeB[edgeIdx] ?? 0;
      const fec = code & 15;

      let c: number;
      if (fec < fecmax) {
        if (fec === 0) {
          c = next >>> 0;
          next += 1;
          pushVertex(c);
        } else {
          c = vertexFifo[(vertexOffset - 1 - fec) & 15] ?? 0;
        }
      } else {
        if (fec === 15) {
          c = decodeIndexDelta(encoded, state, dataEnd, last);
        } else {
          const delta = fec === 13 ? 1 : -1;
          c = (last + delta) >>> 0;
        }
        last = c;
        pushVertex(c);
      }

      out[t * 3] = a;
      out[t * 3 + 1] = b;
      out[t * 3 + 2] = c;
      pushEdge(c, b);
      pushEdge(a, c);
    } else if (code < 0xfe) {
      const codeaux = encoded[codeauxTableOffset + (code & 15)] ?? 0;
      const feb = codeaux >>> 4;
      const fec = codeaux & 15;

      const a = next >>> 0;
      next += 1;

      let b: number;
      if (feb === 0) {
        b = next >>> 0;
        next += 1;
      } else {
        b = vertexFifo[(vertexOffset - 1 - feb) & 15] ?? 0;
      }

      let c: number;
      if (fec === 0) {
        c = next >>> 0;
        next += 1;
      } else {
        c = vertexFifo[(vertexOffset - 1 - fec) & 15] ?? 0;
      }

      out[t * 3] = a;
      out[t * 3 + 1] = b;
      out[t * 3 + 2] = c;
      pushVertex(a);
      if (feb === 0) {
        pushVertex(b);
      }
      if (fec === 0) {
        pushVertex(c);
      }
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
    } else {
      if (state.pos >= dataEnd) {
        throw new FormatError(FORMAT, "truncated", "truncated escape codeaux byte", state.pos);
      }
      const codeaux = encoded[state.pos] ?? 0;
      state.pos += 1;
      if (codeaux === 0) {
        next = 0;
      }

      const fea = code === 0xfe ? 0 : 15;
      const feb = codeaux >>> 4;
      const fec = codeaux & 15;

      let a: number;
      if (fea === 0) {
        a = next >>> 0;
        next += 1;
      } else {
        a = decodeIndexDelta(encoded, state, dataEnd, last);
        last = a;
      }

      let b: number;
      if (feb === 0) {
        b = next >>> 0;
        next += 1;
      } else if (feb === 15) {
        b = decodeIndexDelta(encoded, state, dataEnd, last);
        last = b;
      } else {
        b = vertexFifo[(vertexOffset - 1 - feb) & 15] ?? 0;
      }

      let c: number;
      if (fec === 0) {
        c = next >>> 0;
        next += 1;
      } else if (fec === 15) {
        c = decodeIndexDelta(encoded, state, dataEnd, last);
        last = c;
      } else {
        c = vertexFifo[(vertexOffset - 1 - fec) & 15] ?? 0;
      }

      out[t * 3] = a;
      out[t * 3 + 1] = b;
      out[t * 3 + 2] = c;
      pushVertex(a);
      if (feb === 0 || feb === 15) {
        pushVertex(b);
      }
      if (fec === 0 || fec === 15) {
        pushVertex(c);
      }
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
    }
  }

  if (state.pos !== dataEnd) {
    throw new FormatError(
      FORMAT,
      "invalid-field",
      `index stream ended at ${state.pos}, expected ${dataEnd}`,
      state.pos,
    );
  }

  return out;
}
