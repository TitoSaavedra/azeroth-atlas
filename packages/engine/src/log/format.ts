import type { LogRecord } from "../core/logger.js";

/**
 * Flattens a record into the JSON-lines shape used by the importer and the log viewer: reserved keys first, then the
 * event fields. A field cannot overwrite a reserved key.
 *
 * @param record - The record.
 * @returns A plain object ready for `JSON.stringify`.
 */
export function toFlatRecord(record: LogRecord): Record<string, unknown> {
  const flat: Record<string, unknown> = { ...record.fields };
  flat.timestamp = record.timestamp;
  flat.level = record.level;
  flat.event = record.event;
  flat.trace_id = record.trace_id ?? null;
  flat.span_id = record.span_id ?? null;
  if (record.duration_ms !== undefined) {
    flat.duration_ms = record.duration_ms;
  }
  return flat;
}

/**
 * Produces a deterministic fallback string for non-JSON values without triggering object-to-string lint warnings.
 *
 * @param value - Non-primitive value that could not be JSON-encoded.
 * @returns Readable string representation.
 */
function fallbackString(value: unknown): string {
  if (typeof value === "bigint" || typeof value === "symbol") {
    return value.toString();
  }
  if (typeof value === "function") {
    return `[Function ${value.name || "anonymous"}]`;
  }
  return Object.prototype.toString.call(value);
}

/**
 * Converts fields to attribute values that OpenTelemetry accepts: primitives are kept, everything else is JSON-encoded.
 * Null and undefined values are dropped.
 *
 * @param fields - Fields of a record.
 * @returns A new object with primitive values only.
 */
export function toPrimitiveAttributes(
  fields: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
      continue;
    }
    try {
      const encoded = JSON.stringify(value) as string | undefined;
      out[key] = encoded ?? fallbackString(value);
    } catch {
      out[key] = fallbackString(value);
    }
  }
  return out;
}

/**
 * Serialises a record as one JSON line. Values that JSON cannot represent (bigint, cycles) are replaced by their
 * string form, so the line always parses.
 *
 * @param record - The record.
 * @returns One line without a trailing newline.
 */
export function toJsonLine(record: LogRecord): string {
  const flat = toFlatRecord(record);
  try {
    return JSON.stringify(flat);
  } catch {
    return JSON.stringify(flat, (_key: string, value: unknown) =>
      typeof value === "bigint" || typeof value === "object" ? fallbackString(value) : value,
    );
  }
}
