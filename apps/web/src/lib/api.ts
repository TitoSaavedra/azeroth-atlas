import {
  createApiClient,
  createSearchCache,
  type LayerFeatureCollection,
  type LayerName,
  type MapsResponse,
  type SearchLang,
  type SearchResponse,
} from "@wowmap/api-client";

/**
 * Client of the API. The base URL is empty: the page and `/api/*` share one origin (Vite proxy in development,
 * Caddy in production).
 */
const client = createApiClient({ baseUrl: "" });

/** Session-scoped normalized search cache (design section 16, U5). */
const searchCache = createSearchCache(client);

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

/**
 * Fetch the map points of one layer on one map (`GET /api/layers/:layer?map=:mapId`).
 *
 * @param layer - Layer name (`services`, `flights`, `transport`, etc.).
 * @param mapId - Integer map id.
 * @param signal - Aborts the request when the page no longer needs it.
 * @returns The GeoJSON feature collection.
 * @throws When the request fails or the API answers with a non-2xx status.
 */
export function fetchLayerPoints(
  layer: LayerName,
  mapId: number,
  signal?: AbortSignal,
): Promise<LayerFeatureCollection> {
  return client.listLayerPoints(layer, mapId, signal === undefined ? undefined : { signal });
}

/**
 * Search map points and NPCs (`GET /api/search?q=&lang=&limit=`) through the session-scoped normalized cache.
 *
 * @param query - Raw search query text.
 * @param lang - Search language (`es` or `en`).
 * @param limit - Optional maximum number of results (`1..100`).
 * @param signal - Aborts the request when superseded or closed.
 * @returns Cached or fetched ranked search response.
 * @throws When the request fails or is aborted.
 */
export function searchWorld(
  query: string,
  lang: SearchLang,
  limit = 20,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  return searchCache.search(query, lang, limit, signal === undefined ? undefined : { signal });
}

/**
 * Clear all cached search responses for the current session.
 */
export function clearSearchCache(): void {
  searchCache.clear();
}
