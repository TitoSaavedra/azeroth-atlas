import { trace } from "@opentelemetry/api";

type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

const SINKS: Record<Level, (line: string) => void> = {
  debug: (line) => console.debug(line),
  info: (line) => console.info(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

function serializeFields(fields: Fields): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] =
      value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value;
  }
  return out;
}

/** Writes one JSON line per event, with trace_id and span_id when a span is active. */
function emit(level: Level, msg: string, fields: Fields = {}): void {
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

export const log = {
  debug: (msg: string, fields?: Fields) => emit("debug", msg, fields),
  info: (msg: string, fields?: Fields) => emit("info", msg, fields),
  warn: (msg: string, fields?: Fields) => emit("warn", msg, fields),
  error: (msg: string, fields?: Fields) => emit("error", msg, fields),
};
