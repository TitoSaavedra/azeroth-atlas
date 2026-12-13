/**
 * Typed errors thrown by the API client.
 *
 * Every failure is one of these classes, so callers branch on `instanceof` and on `status` or `code`, never on message text.
 * An abort (from the caller's `AbortSignal`) is not wrapped: the `DOMException` named `AbortError` is rethrown as is.
 */

/** One entry of an error body's `details`: `ErrorDetailDto` for validation errors (`path`, `problem`), other shapes
 *  for route errors (for example `{ stopIndex, nearestYd }`); narrow by `ApiError.code`. */
export type ApiErrorDetail = Readonly<Record<string, unknown>>;

/** The API answered with a non-success status, or with a body the client cannot read. */
export class ApiError extends Error {
  /** HTTP status code of the response, or `0` when the body could not be read as a success response. */
  readonly status: number;

  /**
   * Machine-readable error code: the API's `error` field (for example `validation_error`, `not_found`), or
   * `invalid_json` / `http_error` when the API sent none.
   */
  readonly code: string;

  /** HTTP method of the failed request. */
  readonly method: string;

  /** Request path without the query string. */
  readonly path: string;

  /** Trace id of the request (from the `traceparent` the client sent), for correlating logs. */
  readonly traceId: string;

  /** Entries of the error body's `details`; empty when the body has none. */
  readonly details: readonly ApiErrorDetail[];

  /** The `requestId` of the error body when it is a string (route errors), else `null`. */
  readonly requestId: string | null;

  /**
   * Create an API error.
   *
   * @param init - Error fields.
   * @param init.status - HTTP status code, or `0` when the body could not be parsed.
   * @param init.code - Machine-readable error code.
   * @param init.method - HTTP method of the failed request.
   * @param init.path - Request path without query string.
   * @param init.traceId - Trace id of the request.
   * @param init.message - Human-readable error message.
   * @param init.details - Optional entries of the body's `details`; defaults to none.
   * @param init.requestId - Optional `requestId` of the error body; defaults to `null`.
   * @param init.cause - Optional underlying cause.
   */
  constructor(init: {
    readonly status: number;
    readonly code: string;
    readonly method: string;
    readonly path: string;
    readonly traceId: string;
    readonly message: string;
    readonly details?: readonly ApiErrorDetail[];
    readonly requestId?: string | null;
    readonly cause?: unknown;
  }) {
    super(init.message, { cause: init.cause });
    this.name = "ApiError";
    this.details = init.details ?? [];
    this.requestId = init.requestId ?? null;
    this.status = init.status;
    this.code = init.code;
    this.method = init.method;
    this.path = init.path;
    this.traceId = init.traceId;
  }
}

/** The request never produced a response (offline, DNS, connection refused, CORS). */
export class NetworkError extends Error {
  /** HTTP method of the failed request. */
  readonly method: string;

  /** Request path without the query string. */
  readonly path: string;

  /** Trace id of the request (from the `traceparent` the client sent). */
  readonly traceId: string;

  /**
   * Create a network error that keeps the underlying fetch failure as `cause`.
   *
   * @param init - Network failure metadata.
   * @param init.method - HTTP method of the failed request.
   * @param init.path - Request path without query string.
   * @param init.traceId - Trace id of the request.
   * @param init.cause - Underlying fetch error.
   */
  constructor(init: {
    readonly method: string;
    readonly path: string;
    readonly traceId: string;
    readonly cause: unknown;
  }) {
    super(`network error on ${init.method} ${init.path}`, { cause: init.cause });
    this.name = "NetworkError";
    this.method = init.method;
    this.path = init.path;
    this.traceId = init.traceId;
  }
}

/**
 * Tell whether a thrown value is the abort error of a caller's `AbortSignal`.
 *
 * @param error - Value caught from `fetch`.
 * @returns `true` when the value is an abort (`AbortError`), which the client rethrows unwrapped.
 */
export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}
