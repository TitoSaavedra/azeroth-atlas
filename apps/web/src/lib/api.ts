import { createApiClient, type MapsResponse } from "@wowmap/api-client";

/**
 * Client of the API. The base URL is empty: the page and `/api/*` share one origin (Vite proxy in development,
 * Caddy in production).
 */
const client = createApiClient({ baseUrl: "" });

/**
 * Fetch the world and the imported maps (`GET /api/maps`).
 *
 * @param signal - Aborts the request when the page no longer needs it.
 * @returns The typed body of the response.
 * @throws When the request fails or the API answers with a non-2xx status. The client error carries the HTTP status.
 */
export function fetchMaps(signal?: AbortSignal): Promise<MapsResponse> {
  return client.listMaps(signal === undefined ? undefined : { signal });
}
