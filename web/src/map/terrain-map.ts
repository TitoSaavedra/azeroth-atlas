import L from "leaflet";
import {
  terrainBounds,
  terrainTileUrlTemplate,
  type RenderableMap,
} from "./terrain-geometry";

/** Overzoom allowed beyond the native tile zoom (tiles are upscaled, not fetched). */
const OVERZOOM_LEVELS = 2;

/** Terrain tile layer for one map. Native zoom stops at the importer's max zoom. */
export function createTerrainLayer(map: RenderableMap): L.TileLayer {
  return L.tileLayer(terrainTileUrlTemplate(map.id), {
    tileSize: map.tileSize,
    minZoom: map.minZoom,
    maxNativeZoom: map.maxZoom,
    maxZoom: map.maxZoom + OVERZOOM_LEVELS,
    noWrap: true,
    bounds: terrainBounds(map),
    className: "terrain-tiles",
  });
}

/**
 * Creates a Leaflet map on `container` showing the terrain of `map`, with zoom and
 * pan clamped to the ADT bounds. The caller owns the returned map and must call
 * `remove()` on it.
 */
export function createTerrainMap(container: HTMLElement, map: RenderableMap): L.Map {
  const bounds = terrainBounds(map);
  const leaflet = L.map(container, {
    crs: L.CRS.Simple,
    minZoom: map.minZoom,
    maxZoom: map.maxZoom + OVERZOOM_LEVELS,
    maxBounds: bounds,
    maxBoundsViscosity: 1,
    attributionControl: false,
    worldCopyJump: false,
  });

  createTerrainLayer(map).addTo(leaflet);
  leaflet.fitBounds(bounds);
  return leaflet;
}
