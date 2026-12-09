/**
 * Bounds-checked little-endian reads over binary input, shared by the format decoders.
 *
 * Every read checks the bytes it needs. A read past the end raises a {@link FormatError} with code `truncated`.
 *
 * This module is pure. It uses only ECMAScript built-ins (`DataView`, `Uint8Array`).
 */

import { FormatError } from "./format-error.js";

/** Input accepted by the decoders. */
export type BinaryInput = ArrayBuffer | ArrayBufferView;

/**
 * Creates a `DataView` over an input without copying it.
 *
 * @param input - Buffer or view. A view keeps its own byte offset and length.
 * @returns A `DataView` over exactly the input's bytes.
 */
export function toDataView(input: BinaryInput): DataView {
  if (input instanceof ArrayBuffer) {
    return new DataView(input);
  }
  return new DataView(input.buffer, input.byteOffset, input.byteLength);
}

/**
 * Checks that a range of bytes exists in a view.
 *
 * @param format - Format name for the error message.
 * @param view - The view that is read.
 * @param offset - Start of the range, in bytes.
 * @param length - Length of the range, in bytes.
 * @throws {FormatError} With code `truncated` when the range does not fit.
 */
export function requireBytes(format: string, view: DataView, offset: number, length: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset + length > view.byteLength) {
    throw new FormatError(
      format,
      "truncated",
      `need ${length} bytes at offset ${offset}, buffer has ${view.byteLength}`,
      offset,
    );
  }
}

/**
 * Reads an unsigned 64-bit integer as a JavaScript number. Values above `2^53 - 1` are rejected.
 *
 * @param format - Format name for the error message.
 * @param view - The view to read.
 * @param offset - Byte offset of the value.
 * @returns The value as a number.
 * @throws {FormatError} When the value is out of the safe integer range or the bytes are missing.
 */
export function readU64(format: string, view: DataView, offset: number): number {
  requireBytes(format, view, offset, 8);
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  const value = high * 2 ** 32 + low;
  if (!Number.isSafeInteger(value)) {
    throw new FormatError(format, "invalid-field", `64-bit value at offset ${offset} exceeds 2^53`, offset);
  }
  return value;
}

/**
 * Returns the bytes of a range as a view that shares the buffer. The caller checks the range first.
 *
 * @param view - The view to slice.
 * @param offset - Start of the range.
 * @param length - Length of the range.
 * @returns A `Uint8Array` over the range.
 */
export function bytesAt(view: DataView, offset: number, length: number): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset + offset, length);
}

/**
 * Decodes UTF-8 bytes into a string without the platform `TextDecoder`. Malformed sequences become U+FFFD.
 *
 * @param bytes - UTF-8 bytes.
 * @returns The decoded string.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const first = bytes[i] as number;
    let codePoint = 0xfffd;
    let size = 1;
    if (first < 0x80) {
      codePoint = first;
    } else if (first >= 0xc2 && first < 0xe0 && i + 1 < bytes.length) {
      codePoint = ((first & 0x1f) << 6) | ((bytes[i + 1] as number) & 0x3f);
      size = 2;
    } else if (first >= 0xe0 && first < 0xf0 && i + 2 < bytes.length) {
      codePoint =
        ((first & 0x0f) << 12) | (((bytes[i + 1] as number) & 0x3f) << 6) | ((bytes[i + 2] as number) & 0x3f);
      size = 3;
    } else if (first >= 0xf0 && first < 0xf5 && i + 3 < bytes.length) {
      codePoint =
        ((first & 0x07) << 18) |
        (((bytes[i + 1] as number) & 0x3f) << 12) |
        (((bytes[i + 2] as number) & 0x3f) << 6) |
        ((bytes[i + 3] as number) & 0x3f);
      size = 4;
    }
    out += String.fromCodePoint(codePoint);
    i += size;
  }
  return out;
}
