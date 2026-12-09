import type { Logger } from "pino";
import type { LayerName, LayersRepository } from "../repositories/layers.repo.js";

/** GeoJSON feature properties emitted by `GET /api/layers/:layer`. */
export interface LayerFeatureProperties {
  readonly id: number;
  readonly layer: LayerName;
  readonly kind: string;
  readonly icon: string;
  readonly label: string;
  readonly sublabel: string | null;
  readonly category: string | null;
  readonly serviceKind: string | null;
  readonly faction: string | null;
  readonly rank: number | null;
}

/** Single GeoJSON Point feature for a map point. */
export interface LayerFeature {
  readonly type: "Feature";
  readonly geometry: {
    readonly type: "Point";
    readonly coordinates: readonly [number, number];
  };
  readonly properties: LayerFeatureProperties;
}

/** GeoJSON FeatureCollection returned by `GET /api/layers/:layer`. */
export interface LayerFeatureCollection {
  readonly type: "FeatureCollection";
  readonly features: readonly LayerFeature[];
}

/** Service for querying map point layers as GeoJSON. */
export interface LayersService {
  /**
   * Validate inputs and return a GeoJSON FeatureCollection for a layer and map.
   *
   * @param layer - Requested layer name.
   * @param mapId - Numeric WoW map ID.
   * @returns GeoJSON FeatureCollection.
   */
  getLayerGeoJson(layer: string, mapId: number): Promise<LayerFeatureCollection>;
}

const ALLOWED_LAYERS: ReadonlySet<string> = new Set<LayerName>([
  "services",
  "flights",
  "mobs",
  "transport",
  "gather",
  "user",
]);

/** Error thrown when a requested layer or map ID is invalid. */
export class InvalidLayerQueryError extends Error {
  readonly code: "invalid_layer" | "invalid_map";

  /**
   * Create an {@link InvalidLayerQueryError}.
   *
   * @param code - Machine-readable validation error code.
   * @param message - Human-readable error description.
   */
  constructor(code: "invalid_layer" | "invalid_map", message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Create a {@link LayersService} backed by {@link LayersRepository}.
 *
 * @param repo - Spatial points repository.
 * @param logger - Structured Pino logger.
 * @returns Configured service instance.
 */
export function createLayersService(repo: LayersRepository, logger: Logger): LayersService {
  return {
    async getLayerGeoJson(layer: string, mapId: number): Promise<LayerFeatureCollection> {
      if (!ALLOWED_LAYERS.has(layer)) {
        throw new InvalidLayerQueryError("invalid_layer", `Unsupported layer: ${layer}`);
      }
      if (!Number.isInteger(mapId) || mapId < 0) {
        throw new InvalidLayerQueryError("invalid_map", `Invalid map id: ${String(mapId)}`);
      }

      const validLayer = layer as LayerName;
      const rows = await repo.listPoints(validLayer, mapId);
      logger.info({ layer: validLayer, mapId, count: rows.length }, "layer points loaded");

      return {
        type: "FeatureCollection",
        features: rows.map((row) => ({
          type: "Feature",
          geometry: {
            type: "Point",
            coordinates: [row.lng, row.lat],
          },
          properties: {
            id: row.id,
            layer: row.layer,
            kind: row.kind,
            icon: row.icon,
            label: row.label,
            sublabel: row.sublabel,
            category: row.category,
            serviceKind: row.service_kind,
            faction: row.faction,
            rank: row.rank,
          },
        })),
      };
    },
  };
}
