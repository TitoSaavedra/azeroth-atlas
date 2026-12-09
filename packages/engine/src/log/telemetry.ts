import { ROOT_CONTEXT, SeverityNumber, TraceFlags, trace, type Context, type Tracer } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { LogRecord, LogSink } from "../core/logger.js";
import { toPrimitiveAttributes } from "./format.js";

/** Default OTLP/HTTP receiver of the local collector (design section 20.9). */
export const DEFAULT_OTLP_BASE_URL = "http://127.0.0.1:4318";

/** OpenTelemetry severity numbers for each log level. */
const SEVERITY_NUMBER: Readonly<Record<LogRecord["level"], SeverityNumber>> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

/**
 * Configuration of {@link createTelemetry}.
 */
export interface TelemetryConfig {
  /** `development` exports to the collector; `production` keeps the tracer local. */
  readonly mode: "development" | "production";
  /** Base URL of the OTLP/HTTP receiver. Used in development only. */
  readonly otlpBaseUrl: string;
  /** Service name recorded as the instrumentation scope. */
  readonly serviceName: string;
  /** Service version recorded as the instrumentation scope. */
  readonly serviceVersion: string;
}

/**
 * Telemetry objects of one engine: the tracer for spans, the sinks for logs, and a shutdown that flushes exporters.
 */
export interface Telemetry {
  /** Tracer for the engine's spans. */
  readonly tracer: Tracer;
  /** Log destinations. The console sink is added by the caller. */
  readonly sinks: readonly LogSink[];
  /**
   * Flushes and stops every exporter. Safe to call once.
   *
   * @returns Resolves when the exporters have flushed. Rejects with the exporter's error.
   */
  shutdown(): Promise<void>;
}

/**
 * Creates the tracer and the OTLP log sink. Providers are not registered globally, so two engines never share state.
 * In production no exporter is started: trace ids are still created, so console records carry them.
 *
 * @param config - Mode, receiver and service identity.
 * @returns The telemetry objects.
 */
export function createTelemetry(config: TelemetryConfig): Telemetry {
  if (config.mode === "production") {
    const provider = new TracerProvider();
    return {
      tracer: provider.getTracer(config.serviceName, config.serviceVersion),
      sinks: [],
      shutdown: () => provider.shutdown(),
    };
  }

  const base = config.otlpBaseUrl.replace(/\/+$/, "");
  const tracerProvider = new TracerProvider({
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${base}/v1/traces`, concurrencyLimit: 4 }),
        maxQueueSize: 2048,
        scheduledDelayMillis: 1000,
      }),
    ],
  });
  const loggerProvider = new LoggerProvider({
    processors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: `${base}/v1/logs`, concurrencyLimit: 4 }),
      }),
    ],
  });
  const otelLogger = loggerProvider.getLogger(config.serviceName, config.serviceVersion);

  const otlpSink: LogSink = {
    write(record: LogRecord): void {
      const context: Context =
        record.trace_id !== undefined && record.span_id !== undefined
          ? trace.setSpanContext(ROOT_CONTEXT, {
              traceId: record.trace_id,
              spanId: record.span_id,
              traceFlags: TraceFlags.SAMPLED,
              isRemote: false,
            })
          : ROOT_CONTEXT;
      otelLogger.emit({
        severityNumber: SEVERITY_NUMBER[record.level],
        severityText: record.level.toUpperCase(),
        body: record.event,
        timestamp: Date.parse(record.timestamp),
        attributes: toPrimitiveAttributes({ ...record.fields, duration_ms: record.duration_ms }),
        context,
      });
    },
  };

  return {
    tracer: tracerProvider.getTracer(config.serviceName, config.serviceVersion),
    sinks: [otlpSink],
    shutdown: async () => {
      await Promise.all([tracerProvider.shutdown(), loggerProvider.shutdown()]);
    },
  };
}
