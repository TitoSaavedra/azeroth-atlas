import {
  ROOT_CONTEXT,
  SpanStatusCode,
  defaultTextMapSetter,
  isSpanContextValid,
  trace,
  type Attributes,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { LogFields, LogLevel, LogRecord, LogSink, Logger } from "../core/logger.js";
import { redactFields, redactText } from "./redact.js";

/** Order of severities, lowest first. */
const LEVEL_RANK: Readonly<Record<LogLevel, number>> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * Options of {@link createLogger}. Everything the logger needs is passed in; it reads no globals.
 */
export interface LoggerOptions {
  /** Destinations of every record. */
  readonly sinks: readonly LogSink[];
  /** Tracer that creates the spans. A no-op tracer keeps logs without trace ids. */
  readonly tracer: Tracer;
  /** Monotonic clock in milliseconds, used for span durations. */
  readonly nowMs: () => number;
  /** Lowest severity that is written. */
  readonly minLevel: LogLevel;
  /** Fields added to every record of the root logger, for example the service name. */
  readonly baseFields?: LogFields;
}

/** Shared state of a logger tree: the synchronous span stack. */
interface TraceState {
  /** Spans started synchronously and not yet returned. The top is the parent of the next span. */
  readonly stack: Span[];
}

/** Options of one record: the span it belongs to and, for span ends, its duration. */
interface EmitOptions {
  /** Span the record belongs to. */
  readonly span?: Span | undefined;
  /** Duration of the span in milliseconds, for span end records. */
  readonly durationMs?: number;
}

/**
 * Creates the root logger.
 *
 * @param options - Sinks, tracer, clock and level.
 * @returns The root logger. Children made with `child` share its sinks and span stack.
 */
export function createLogger(options: LoggerOptions): Logger {
  return buildLogger(options, { stack: [] }, options.baseFields ?? {}, new W3CTraceContextPropagator());
}

/**
 * Builds a logger bound to a shared trace state and a fixed set of fields.
 *
 * @param options - The root options.
 * @param state - The span stack shared by the tree.
 * @param fields - Fields added to every record of this logger.
 * @param propagator - W3C propagator used by `traceparent`.
 * @returns The logger.
 */
function buildLogger(
  options: LoggerOptions,
  state: TraceState,
  fields: LogFields,
  propagator: W3CTraceContextPropagator,
): Logger {
  /**
   * Returns the innermost synchronous span, if any.
   *
   * @returns The span or `undefined`.
   */
  const current = (): Span | undefined => state.stack[state.stack.length - 1];

  /**
   * Writes one record to every sink. A failing sink is reported on the console as a last resort, so one broken
   * destination never stops the others.
   *
   * @param level - Severity.
   * @param event - Event name.
   * @param extra - Fields of this record.
   * @param emitOptions - Span and duration of the record.
   */
  const emit = (level: LogLevel, event: string, extra: LogFields, emitOptions: EmitOptions): void => {
    if (LEVEL_RANK[level] < LEVEL_RANK[options.minLevel]) {
      return;
    }
    const ids = emitOptions.span?.spanContext();
    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      event,
      ...(ids !== undefined && isSpanContextValid(ids) ? { trace_id: ids.traceId, span_id: ids.spanId } : {}),
      ...(emitOptions.durationMs !== undefined ? { duration_ms: emitOptions.durationMs } : {}),
      fields: redactFields({ ...fields, ...extra }),
    };
    for (const sink of options.sinks) {
      try {
        sink.write(record);
      } catch (sinkError: unknown) {
        console.error(JSON.stringify({ event: "log.sink-failed", level: "error", error: describe(sinkError) }));
      }
    }
  };

  /**
   * Ends a span and writes its end record.
   *
   * @param name - Span name.
   * @param span - The span.
   * @param extra - Fields of the end record.
   * @param startedMs - Start time from the monotonic clock.
   * @param failure - The thrown value, when the work failed; `undefined` on success.
   * @param failed - `true` when the work threw or rejected.
   */
  const finishSpan = (
    name: string,
    span: Span,
    extra: LogFields,
    startedMs: number,
    failure: unknown,
    failed: boolean,
  ): void => {
    const durationMs = Math.max(0, options.nowMs() - startedMs);
    if (failed) {
      const described = describe(failure);
      span.setStatus({ code: SpanStatusCode.ERROR, message: described.message });
      span.recordException(failure instanceof Error ? failure : new Error(described.message));
      span.end();
      emit("error", `${name}.end`, { ...extra, error: described }, { span, durationMs });
      return;
    }
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
    emit("info", `${name}.end`, extra, { span, durationMs });
  };

  return {
    debug(event, extra = {}) {
      emit("debug", event, extra, { span: current() });
    },
    info(event, extra = {}) {
      emit("info", event, extra, { span: current() });
    },
    warn(event, extra = {}) {
      emit("warn", event, extra, { span: current() });
    },
    error(event, error, extra = {}) {
      emit("error", event, { ...extra, error: describe(error) }, { span: current() });
    },
    span<T>(name: string, extra: LogFields, work: () => T): T {
      const parent = current();
      const parentContext = parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT;
      const span = options.tracer.startSpan(name, { attributes: toAttributes({ ...fields, ...extra }) }, parentContext);
      const startedMs = options.nowMs();
      emit("debug", `${name}.start`, extra, { span });

      state.stack.push(span);
      let result: T;
      try {
        result = work();
      } catch (error: unknown) {
        removeFromStack(state, span);
        finishSpan(name, span, extra, startedMs, error, true);
        throw error;
      }
      removeFromStack(state, span);

      if (isPromiseLike(result)) {
        return result.then(
          (value: unknown) => {
            finishSpan(name, span, extra, startedMs, undefined, false);
            return value;
          },
          (error: unknown) => {
            finishSpan(name, span, extra, startedMs, error, true);
            throw error;
          },
        ) as unknown as T;
      }
      finishSpan(name, span, extra, startedMs, undefined, false);
      return result;
    },
    traceparent(): string | undefined {
      const span = current();
      if (span === undefined || !isSpanContextValid(span.spanContext())) {
        return undefined;
      }
      const carrier: Record<string, string> = {};
      propagator.inject(trace.setSpan(ROOT_CONTEXT, span), carrier, defaultTextMapSetter);
      return carrier.traceparent;
    },
    child(extra: LogFields): Logger {
      return buildLogger(options, state, { ...fields, ...extra }, propagator);
    },
  };
}

/**
 * Removes a span from the synchronous stack. A span that is not on the stack is left alone.
 *
 * @param state - The shared trace state.
 * @param span - The span to remove.
 */
function removeFromStack(state: TraceState, span: Span): void {
  const index = state.stack.lastIndexOf(span);
  if (index >= 0) {
    state.stack.splice(index, 1);
  }
}

/**
 * Converts log fields to OpenTelemetry span attributes. Non-primitive values are JSON-encoded.
 *
 * @param fields - Raw fields; they are redacted here before they reach the span.
 * @returns Attributes with primitive values.
 */
function toAttributes(fields: LogFields): Attributes {
  const attributes: Attributes = {};
  for (const [key, value] of Object.entries(redactFields(fields))) {
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      attributes[key] = value;
    } else {
      attributes[key] = safeJson(value);
    }
  }
  return attributes;
}

/**
 * Encodes a value as JSON, falling back to its string form when that fails.
 *
 * @param value - Any value.
 * @returns A string.
 */
function safeJson(value: unknown): string {
  try {
    const encoded = JSON.stringify(value) as string | undefined;
    return encoded ?? Object.prototype.toString.call(value);
  } catch {
    if (typeof value === "bigint" || typeof value === "symbol") {
      return value.toString();
    }
    return Object.prototype.toString.call(value);
  }
}

/**
 * Describes a thrown value for a log record: name, message and stack, with secrets removed.
 *
 * @param error - Any thrown value.
 * @returns Flat description.
 */
export function describe(error: unknown): { name: string; message: string; stack?: string } {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: redactText(error.message),
      ...(error.stack !== undefined ? { stack: redactText(error.stack) } : {}),
    };
  }
  return { name: "NonError", message: redactText(safeJson(error)) };
}

/**
 * Tells whether a value is promise-like.
 *
 * @param value - Any value.
 * @returns `true` when the value has a callable `then`.
 */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}
