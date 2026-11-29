import { propagation, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { TracerProvider } from "@opentelemetry/sdk-trace";

/**
 * Browser tracing: every `fetch` gets a span and a W3C `traceparent` header, so the
 * API log lines carry the same trace_id. No span exporter is configured on purpose
 * (the traces only correlate logs); add one here if a collector is ever run.
 */
export function initTracing(): void {
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [] }));
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  registerInstrumentations({
    instrumentations: [new FetchInstrumentation({ ignoreNetworkEvents: true })],
  });
}
