import { Hono } from "hono";
import type { MapsService } from "../../services/maps.service.js";

/**
 * Builds the maps HTTP route.
 *
 * @param maps - Maps service returning imported maps and world metadata.
 * @returns Hono sub-app serving `GET /`.
 */
export function mapsRoute(maps: MapsService): Hono {
  const route = new Hono();

  route.get("/", async (c) => {
    return c.json(await maps.listMaps());
  });

  return route;
}
