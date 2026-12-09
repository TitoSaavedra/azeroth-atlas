/**
 * Typed error raised by the format decoders. Readers reject unknown versions and malformed data with a code; they never
 * guess a layout.
 *
 * This module is pure.
 */

/** Codes of {@link FormatError}. */
export type FormatErrorCode =
  | "bad-magic"
  | "unsupported-version"
  | "unsupported-feature"
  | "truncated"
  | "invalid-field"
  | "invalid-index";

/**
 * Error raised when binary or JSON data does not match its format.
 */
export class FormatError extends Error {
  /** Machine-readable reason. */
  readonly code: FormatErrorCode;
  /** Name of the format, for example `"WTI1"` or `"index.json"`. */
  readonly format: string;
  /** Byte offset of the problem, when it is known. */
  readonly offset: number | undefined;

  /**
   * Creates a format error.
   *
   * @param format - Name of the format.
   * @param code - Machine-readable reason.
   * @param message - Human-readable description in English.
   * @param offset - Byte offset of the problem, if known.
   */
  constructor(format: string, code: FormatErrorCode, message: string, offset?: number) {
    super(`${format}: ${message}`);
    this.name = "FormatError";
    this.code = code;
    this.format = format;
    this.offset = offset;
  }
}
