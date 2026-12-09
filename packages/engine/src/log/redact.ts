import type { LogFields } from '../core/logger.js';

/** Replacement text for every redacted value. */
export const REDACTED = '[redacted]';

/** Keys whose values are never logged. */
const SECRET_KEY = /token|secret|passw|pwd|authorization|cookie|api[-_]?key|session|credential|private[-_]?key/i;

/** Authorization-style values inside free text. */
const AUTH_IN_TEXT = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

/** Nesting depth past which values are replaced by a marker, to keep records bounded. */
const MAX_DEPTH = 4;

/**
 * Removes secrets from a string: authorization values are replaced by `[redacted]`.
 *
 * @param text - Any text, such as an error message or a URL.
 * @returns The text with authorization values removed.
 */
export function redactText(text: string): string {
  return text.replace(AUTH_IN_TEXT, (_match, scheme: string) => `${scheme} ${REDACTED}`);
}

/**
 * Returns a copy of log fields with secrets removed. Keys that look like credentials are replaced entirely. Strings
 * are scanned for authorization values. Nested objects are walked up to {@link MAX_DEPTH}.
 *
 * @param fields - The fields of one record.
 * @returns A new object; the input is not changed.
 */
export function redactFields(fields: LogFields): LogFields {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = SECRET_KEY.test(key) ? REDACTED : redactValue(value, 0);
  }
  return out;
}

/**
 * Redacts one value recursively.
 *
 * @param value - Any JSON-like value.
 * @param depth - Current nesting depth.
 * @returns The redacted value.
 */
function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return '[truncated]';
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) ? REDACTED : redactValue(inner, depth + 1);
  }
  return out;
}
