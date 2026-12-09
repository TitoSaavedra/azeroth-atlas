import { trace } from "@opentelemetry/api";

/** Severity of a log record. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Structured fields of a log record. Values that are `Error` objects are expanded to name, message and stack. */
export type LogFields = Record<string, unknown>;

const SINKS: Record<LogLevel, (line: string) => void> = {
  debug: (line) => {
    console.debug(line);
  },
  info: (line) => {
    console.info(line);
  },
  warn: (line) => {
    console.warn(line);
  },
  error: (line) => {
    console.error(line);
  },
};

/**
 * Expand `Error` values to plain objects so that `JSON.stringify` keeps their name, message and stack.
 *
 * @param fields - The fields passed by the caller.
 * @returns A copy of the fields, with every `Error` value replaced by its serialisable parts.
 */
function serializeFields(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value;
  }
  return out;
}

/**
 * Write one JSON line per event. The line carries `trace_id` and `span_id` when a span is active.
 *
 * @param level - Severity of the record.
 * @param msg - Event name, for example `"maps request finished"`.
 * @param fields - Extra structured fields. Never put secrets, tokens or personal data here.
 */
function emit(level: LogLevel, msg: string, fields: LogFields = {}): void {
  const spanContext = trace.getActiveSpan()?.spanContext();
  const line = {
    level,
    time: new Date().toISOString(),
    service: "wowmap-web",
    msg,
    ...(spanContext ? { trace_id: spanContext.traceId, span_id: spanContext.spanId } : {}),
    ...serializeFields(fields),
  };
  SINKS[level](JSON.stringify(line));
}

/**
 * Structured logger for the UI. Every record is one JSON line on the console.
 */
export const log = {
  /**
   * Log a debug record.
   *
   * @param msg - Event name.
   * @param fields - Extra structured fields.
   */
  debug: (msg: string, fields?: LogFields): void => {
    emit("debug", msg, fields);
  },
  /**
   * Log an info record.
   *
   * @param msg - Event name.
   * @param fields - Extra structured fields.
   */
  info: (msg: string, fields?: LogFields): void => {
    emit("info", msg, fields);
  },
  /**
   * Log a warning record.
   *
   * @param msg - Event name.
   * @param fields - Extra structured fields.
   */
  warn: (msg: string, fields?: LogFields): void => {
    emit("warn", msg, fields);
  },
  /**
   * Log an error record. Pass the caught error in `fields.err` so its stack is kept.
   *
   * @param msg - Event name.
   * @param fields - Extra structured fields.
   */
  error: (msg: string, fields?: LogFields): void => {
    emit("error", msg, fields);
  },
};
