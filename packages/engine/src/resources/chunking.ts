/** A row range of a subresource, as one write call. */
export interface RowChunk {
  /** First block row (or texel row for uncompressed formats) of the chunk. */
  readonly startRow: number;
  /** Rows in the chunk. */
  readonly rows: number;
  /** Byte offset of the chunk inside the subresource data. */
  readonly byteOffset: number;
  /** Bytes of the chunk. */
  readonly byteLength: number;
}

/**
 * Splits a subresource into row chunks, each at most `maxBytes` long. A single row longer than `maxBytes` is written
 * alone, because a row cannot be split across calls.
 *
 * @param blockRows - Rows of blocks (or texels) in the subresource. Must be a non-negative integer.
 * @param bytesPerRow - Bytes of one row of blocks (or texels). Must be positive.
 * @param maxBytes - Largest allowed chunk in bytes. Must be positive.
 * @returns Chunks in row order. Empty when `blockRows` is zero.
 * @throws {RangeError} When `bytesPerRow` or `maxBytes` is not positive.
 */
export function planRowChunks(blockRows: number, bytesPerRow: number, maxBytes: number): RowChunk[] {
  if (!(bytesPerRow > 0) || !(maxBytes > 0)) {
    throw new RangeError("bytesPerRow and maxBytes must be positive");
  }
  const rowsPerChunk = Math.max(1, Math.floor(maxBytes / bytesPerRow));
  const chunks: RowChunk[] = [];
  for (let startRow = 0; startRow < blockRows; startRow += rowsPerChunk) {
    const rows = Math.min(rowsPerChunk, blockRows - startRow);
    chunks.push({ startRow, rows, byteOffset: startRow * bytesPerRow, byteLength: rows * bytesPerRow });
  }
  return chunks;
}

/**
 * Returns the block footprint of a texture format in texels: 4 x 4 for the block-compressed formats the engine uses,
 * 1 x 1 for uncompressed formats.
 *
 * @param format - The texture format.
 * @returns Block width and height in texels.
 */
export function blockSize(format: GPUTextureFormat): { readonly width: number; readonly height: number } {
  switch (format) {
    case "bc7-rgba-unorm":
    case "astc-4x4-unorm":
    case "etc2-rgba8unorm":
      return { width: 4, height: 4 };
    default:
      return { width: 1, height: 1 };
  }
}

/**
 * Returns the size of a mip level in texels, never smaller than one texel.
 *
 * @param size - Size of level 0 in texels.
 * @param mip - Mip level.
 * @returns The size of the level.
 */
export function mipExtent(size: number, mip: number): number {
  return Math.max(1, size >> mip);
}
