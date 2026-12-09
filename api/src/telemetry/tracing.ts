/**
 * OpenTelemetry bootstrap. Loaded before the app with `node --import`, so the
 * auto-instrumentations (http, pg) can patch their modules first.
 *
 * - W3C Trace Context is the propagator, so an incoming `traceparent` is honored.
 * - No span exporter is configured: traces only exist to correlate logs
 *   (trace_id / span_id). Set OTEL_TRACES_EXPORTER to enable an exporter later.
 */
import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { diag, DiagLogLevel } from "@opentelemetry/api";

const serviceName = process.env.OTEL_SERVICE_NAME ?? "wowmap-api";

diag.setLogger(
  {
    error: (msg) => process.stderr.write(JSON.stringify({ level: "error", source: "otel", msg }) + "\n"),
    warn: (msg) => process.stderr.write(JSON.stringify({ level: "warn", source: "otel", msg }) + "\n"),
    info: () => undefined,
    debug: () => undefined,
    verbose: () => undefined,
  },
  DiagLogLevel.WARN,
);

// The NodeSDK default text map propagator is W3C Trace Context (+ baggage), so
// incoming `traceparent` headers are honored without extra configuration.
const sdk = new NodeSDK({
  serviceName,
  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-fs": { enabled: false },
    }),
  ],
});

sdk.start();

const shutdown = (): void => {
  sdk
    .shutdown()
    .catch((error: unknown) => {
      process.stderr.write(
        JSON.stringify({ level: "error", source: "otel", msg: "shutdown failed", err: String(error) }) + "\n",
      );
    })
    .finally(() => process.exit(0));
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
