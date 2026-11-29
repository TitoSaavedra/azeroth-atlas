import { Hono } from "hono";
import type { MapsService } from "../../services/maps.service.js";

export function mapsRoute(maps: MapsService): Hono {
  const route = new Hono();

  route.get("/", async (c) => {
    return c.json(await maps.listMaps());
  });

  return route;
}
