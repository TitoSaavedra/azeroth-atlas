import { Hono } from "hono";
import { InvalidLayerQueryError, type LayersService } from "../../services/layers.service.js";

/**
 * Build Hono routes for `/api/layers/:layer`.
 *
 * @param layers - Layers service instance.
 * @returns Configured Hono router.
 */
export function layersRoute(layers: LayersService): Hono {
  const route = new Hono();

  route.get("/:layer", async (c) => {
    const layer = c.req.param("layer");
    const rawMap = c.req.query("map");
    if (rawMap === undefined || !/^\d+$/.test(rawMap)) {
      return c.json({ error: "invalid_map" }, 400);
    }

    const mapId = Number(rawMap);
    try {
      const geojson = await layers.getLayerGeoJson(layer, mapId);
      return c.json(geojson);
    } catch (error) {
      if (error instanceof InvalidLayerQueryError) {
        return c.json({ error: error.code }, 400);
      }
      throw error;
    }
  });

  return route;
}
