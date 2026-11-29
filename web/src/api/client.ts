import type { MapsResponse } from "./types";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`API responded with HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
  }
}

/**
 * Typed client for the API. Requests go through the global `fetch`, which the
 * OpenTelemetry fetch instrumentation wraps to send `traceparent`.
 */
export async function fetchMaps(signal?: AbortSignal): Promise<MapsResponse> {
  const response = await fetch("/api/maps", {
    headers: { Accept: "application/json" },
    signal: signal ?? null,
  });
  if (!response.ok) {
    throw new ApiError(response.status);
  }
  return (await response.json()) as MapsResponse;
}
