/**
 * W3C Trace Context `traceparent` helpers for the API client.
 *
 * Every request to `/api/` carries a `traceparent` header (design.md section 20.9). The caller can supply the current
 * context (for example from the OpenTelemetry API in the UI); without one, the client starts a new sampled trace per request.
 */

/** Pattern of a valid `traceparent` value: version 00, 32 hex trace id, 16 hex span id, 2 hex flags. */
const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** Length in bytes of the random material for one trace: 16 bytes for the trace id and 8 for the span id. */
const RANDOM_BYTES = 24;

/**
 * Create a new `traceparent` value with random trace and span ids, marked as sampled.
 *
 * @returns A `traceparent` string in the form `00-<32 hex>-<16 hex>-01`.
 * @throws TypeError when the runtime has no `crypto.getRandomValues`.
 */
export function newTraceparent(): string {
  const bytes = new Uint8Array(RANDOM_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `00-${hex.slice(0, 32)}-${hex.slice(32, 48)}-01`;
}

/**
 * Check a `traceparent` value and return its trace id, or `undefined` when it is malformed or all zeros.
 *
 * @param value - Candidate `traceparent` header value.
 * @returns The 32-character trace id when the value is valid, otherwise `undefined`.
 */
export function traceIdOf(value: string): string | undefined {
  const match = TRACEPARENT_PATTERN.exec(value);
  const traceId = match?.[1];
  const spanId = match?.[2];
  if (traceId === undefined || spanId === undefined) {
    return undefined;
  }
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) {
    return undefined;
  }
  return traceId;
}
