/**
 * Stable error codes reported by the engine. The UI maps each code to a translated message (map-ui U14).
 */
export type EngineErrorCode =
  | "webgpu-unavailable"
  | "adapter-unavailable"
  | "device-request-failed"
  | "device-restore-failed"
  | "layer-init-failed"
  | "layer-failed"
  | "resource-missing"
  | "worker-failed"
  | "frame-loop-stopped"
  | "engine-disposed";

/** Values allowed in error details. Objects and arrays are not allowed, so details stay flat and loggable. */
export type ErrorDetails = Readonly<Record<string, string | number | boolean>>;

/**
 * Typed engine error. Every error that leaves the engine carries a stable `code`.
 */
export class EngineError extends Error {
  /** Stable, machine-readable code. */
  readonly code: EngineErrorCode;
  /** Flat, loggable context. Never holds secrets or install paths. */
  readonly details: ErrorDetails;

  /**
   * Creates a typed engine error.
   *
   * @param code - Stable error code.
   * @param message - Developer-facing message in English.
   * @param details - Optional flat context for logs.
   * @param options - Optional error options.
   * @param options.cause - Optional underlying cause.
   */
  constructor(code: EngineErrorCode, message: string, details: ErrorDetails = {}, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EngineError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Narrows an unknown thrown value to an {@link EngineError}.
 *
 * @param value - Any thrown value.
 * @returns `true` when the value is an engine error.
 */
export function isEngineError(value: unknown): value is EngineError {
  return value instanceof EngineError;
}
