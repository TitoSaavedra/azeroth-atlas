import { propagation, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { TracerProvider } from "@opentelemetry/sdk-trace";

/** Only API calls are traced. Everything else (map tiles, the app's own files) is left alone. */
const API_URL = /^(?!.*\/api\/)/;

/**
 * Browser tracing: every `/api/` `fetch` gets a span and a W3C `traceparent` header, so
 * the API log lines carry the same trace_id. No span exporter is configured on purpose
 * (the traces only correlate logs); add one here if a collector is ever run.
 *
 * The fetch instrumentation always injects headers into same-origin requests, so the
 * other URLs are excluded through `ignoreUrls`: an untraced request gets no headers at
 * all. That keeps tile requests identical on every load, which the immutable cache needs.
 */
export function initTracing(): void {
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [] }));
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  registerInstrumentations({
    instrumentations: [new FetchInstrumentation({ ignoreNetworkEvents: true, ignoreUrls: [API_URL] })],
  });
}
