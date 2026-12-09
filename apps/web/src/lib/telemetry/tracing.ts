import { propagation, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { TracerProvider } from "@opentelemetry/sdk-trace";

/**
 * Matches every URL that is not an `/api/` request. Those requests get no span and no `traceparent`, so asset
 * requests stay identical on every load and the immutable cache keeps working (spec O4).
 */
const NON_API_URL = /^(?!.*\/api\/)/;

/**
 * Start browser tracing. Every `/api/` `fetch` gets a span and a W3C `traceparent` header, so the API log lines
 * carry the same `trace_id`. No span exporter is configured yet: the spans only correlate logs. The OTLP exporter
 * to the development collector is added with the serving change (spec 20.9).
 *
 * @remarks Call once, before the first request, from `main.ts`.
 */
export function initTracing(): void {
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [] }));
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  registerInstrumentations({
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- @opentelemetry/instrumentation-fetch is the pinned fetch instrumentation package
    instrumentations: [new FetchInstrumentation({ ignoreNetworkEvents: true, ignoreUrls: [NON_API_URL] })],
  });
}
