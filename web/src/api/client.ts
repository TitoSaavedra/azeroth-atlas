import type { MapsResponse } from "./types";

/**
 * An error answer from the API, with its HTTP status.
 */
export class ApiError extends Error {
  readonly status: number;

  /**
   * Build the error for a status code.
   *
   * @param status - The HTTP status the API answered with.
   */
  constructor(status: number) {
    super(`API responded with HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
  }
}

/**
 * Fetch the world and the maps.
 *
 * @param signal - Aborts the request when the page no longer needs it.
 * @returns The body of `GET /api/maps`.
 * @throws ApiError when the API answers with a non-2xx status.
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
