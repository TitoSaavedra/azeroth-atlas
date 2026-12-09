import pino, { type Logger } from "pino";
import { trace } from "@opentelemetry/api";

/**
 * Root JSON logger. Every line carries `trace_id` and `span_id` from the active
 * OpenTelemetry span (when there is one), so logs join up with traces.
 * Never log secrets or personal data: pass only identifiers and counts.
 *
 * @param level - Minimum Pino log level.
 * @returns Configured Pino logger.
 */
export function createLogger(level: string): Logger {
  return pino({
    level,
    base: { service: "wowmap-api" },
    formatters: {
      level: (label) => ({ level: label }),
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const spanContext = trace.getActiveSpan()?.spanContext();
      if (!spanContext) {
        return {};
      }
      return { trace_id: spanContext.traceId, span_id: spanContext.spanId };
    },
  });
}
