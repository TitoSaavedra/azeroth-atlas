/** Log severity, from most to least verbose. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Structured fields of a log record. Values must be JSON-serialisable. Secrets are redacted before a sink sees them. */
export type LogFields = Readonly<Record<string, unknown>>;

/**
 * One log record as delivered to a sink. Keys follow the W3C trace context naming used across the project
 * (`trace_id`, `span_id`) so records match the importer and the API.
 */
export interface LogRecord {
  /** ISO 8601 time of the record. */
  readonly timestamp: string;
  /** Severity. */
  readonly level: LogLevel;
  /** Dotted event name, English, for example `gpu.device-lost`. */
  readonly event: string;
  /** 32 hex characters of the active trace, when one exists. */
  readonly trace_id?: string;
  /** 16 hex characters of the active span, when one exists. */
  readonly span_id?: string;
  /** Duration in milliseconds, set on span end records. */
  readonly duration_ms?: number;
  /** Event fields after redaction. */
  readonly fields: LogFields;
}

/**
 * Destination of log records (console mirror, OpenTelemetry exporter, test buffer).
 */
export interface LogSink {
  /**
   * Accepts one record. Must not throw; a sink that fails reports nothing further.
   *
   * @param record - The redacted record.
   */
  write(record: LogRecord): void;
}

/**
 * Structured logger with OpenTelemetry span support. Created once in the composition root and passed down.
 */
export interface Logger {
  /**
   * Logs at `debug`.
   *
   * @param event - Dotted English event name.
   * @param fields - Optional structured fields.
   */
  debug(event: string, fields?: LogFields): void;
  /**
   * Logs at `info`.
   *
   * @param event - Dotted English event name.
   * @param fields - Optional structured fields.
   */
  info(event: string, fields?: LogFields): void;
  /**
   * Logs at `warn`.
   *
   * @param event - Dotted English event name.
   * @param fields - Optional structured fields.
   */
  warn(event: string, fields?: LogFields): void;
  /**
   * Logs at `error` with the error name, message and stack.
   *
   * @param event - Dotted English event name.
   * @param error - The thrown value; its stack is recorded when present.
   * @param fields - Optional structured fields (for example the resource name).
   */
  error(event: string, error: unknown, fields?: LogFields): void;
  /**
   * Runs `work` inside a span. Logs the start at `debug` and the end at `info` (or `error` when it throws or rejects)
   * with `duration_ms`. Works for synchronous and promise-returning work.
   *
   * @param name - Span name, for example `gpu.request-device`.
   * @param fields - Attributes set on the span and on the records.
   * @param work - The operation. Its return value (or rejection) is passed through.
   * @returns The value returned by `work`.
   */
  span<T>(name: string, fields: LogFields, work: () => T): T;
  /**
   * Returns a W3C `traceparent` header value for the active span, to send with a message to another thread.
   *
   * @returns The header value, or `undefined` when no valid span is active.
   */
  traceparent(): string | undefined;
  /**
   * Returns a logger that adds fixed fields to every record.
   *
   * @param fields - Fields merged into each record of the child.
   * @returns The child logger.
   */
  child(fields: LogFields): Logger;
}
