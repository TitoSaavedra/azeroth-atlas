import { lngLatToCell, type LngLat, type PlacedMap } from "./world-geometry";

/**
 * Drawing tool types supported by review annotations.
 */
export type AnnotationToolType = "pin" | "rect" | "polygon" | "arrow";

/**
 * Optional classification tag for an annotation.
 */
export type AnnotationKind = "bug" | "visual" | "idea" | "question";

/**
 * Lifecycle status of an annotation.
 */
export type AnnotationStatus = "open" | "resolved";

/**
 * 2D coordinate pair (`[lng, lat]` in degrees or `[worldX, worldY]` in ADT grid units).
 */
export type Position2D = [number, number];

/**
 * Axis-aligned 2D bounding box `[minX, minY, maxX, maxY]`.
 */
export type Bbox2D = [number, number, number, number];

/**
 * GeoJSON Point geometry.
 */
export interface GeoJsonPoint {
  type: "Point";
  coordinates: Position2D;
}

/**
 * GeoJSON LineString geometry.
 */
export interface GeoJsonLineString {
  type: "LineString";
  coordinates: Position2D[];
}

/**
 * GeoJSON Polygon geometry.
 */
export interface GeoJsonPolygon {
  type: "Polygon";
  coordinates: Position2D[][];
}

/**
 * GeoJSON geometry union supported by annotations.
 */
export type GeoJsonGeometry = GeoJsonPoint | GeoJsonLineString | GeoJsonPolygon;

/**
 * Dual-coordinate annotation geometry in MapLibre degrees (`lngLat`) and ADT grid units (`world`).
 */
export interface AnnotationGeometry {
  lngLat: GeoJsonGeometry;
  world: GeoJsonGeometry;
}

/**
 * Dual-coordinate bounding boxes in degrees (`lngLat`) and ADT grid units (`world`).
 */
export interface AnnotationBbox {
  lngLat: Bbox2D;
  world: Bbox2D;
}

/**
 * Combined geometry and bounding boxes produced from user-drawn points.
 */
export interface BuiltAnnotationGeometry {
  geometry: AnnotationGeometry;
  bbox: AnnotationBbox;
}

/**
 * Placed continent map intersected by an annotation, with its intersected continent-local ADT keys.
 */
export interface UnderneathMap {
  id: number;
  internalName: string;
  adts: string[];
}

/**
 * Terrain chunk (`0..15` inside an ADT) intersected by a small annotation.
 */
export interface UnderneathChunk {
  mapId: number;
  adt: string;
  cx: number;
  cy: number;
}

/**
 * Spatial context resolved underneath an annotation's world bounding box.
 */
export interface AnnotationUnderneath {
  maps: UnderneathMap[];
  chunks: UnderneathChunk[];
  z8Tiles: string[];
}

/**
 * Placed map input accepted by {@link resolveUnderneath}, optionally carrying `internalName`.
 */
export type PlacedNamedMap = PlacedMap & { readonly internalName?: string };

const CHUNKS_PER_ADT = 16;
const Z8_GRID_SIZE = 256;
const GRID_EPSILON = 1e-9;

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function assertValidPoints(points: readonly LngLat[], minimumCount: number, toolType: AnnotationToolType): void {
  if (points.length < minimumCount) {
    throw new Error(`Annotation tool "${toolType}" requires at least ${minimumCount} point(s), got ${points.length}`);
  }
  for (const [index, point] of points.entries()) {
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
      throw new Error(`Annotation point at index ${index} must have finite [lng, lat] coordinates`);
    }
  }
}

function computeBbox(points: readonly Position2D[]): Bbox2D {
  const first = points[0];
  if (!first) {
    throw new Error("Cannot compute bounding box for empty point list");
  }
  let minX = first[0];
  let minY = first[1];
  let maxX = first[0];
  let maxY = first[1];

  for (let i = 1; i < points.length; i += 1) {
    const pt = points[i];
    if (!pt) {
      continue;
    }
    if (pt[0] < minX) minX = pt[0];
    if (pt[1] < minY) minY = pt[1];
    if (pt[0] > maxX) maxX = pt[0];
    if (pt[1] > maxY) maxY = pt[1];
  }
  return [minX, minY, maxX, maxY];
}

function toWorldPoint(point: LngLat, sizeAdt: number): Position2D {
  const [wx, wy] = lngLatToCell(point[0], point[1], sizeAdt);
  return [wx, wy];
}

function cellRangeForInterval(minVal: number, maxVal: number): readonly [number, number] {
  const start = Math.floor(minVal + GRID_EPSILON);
  const end = maxVal > minVal + GRID_EPSILON ? Math.ceil(maxVal - GRID_EPSILON) - 1 : start;
  return [start, Math.max(start, end)];
}

/**
 * Build GeoJSON geometries and bounding boxes in both `lngLat` (degrees) and `world` (ADT grid units) from drawn points.
 *
 * @param toolType - Active annotation drawing tool (`"pin"`, `"rect"`, `"polygon"`, or `"arrow"`).
 * @param lngLatPoints - Input vertices in `[lng, lat]` degrees.
 * @param sizeAdt - Side length of the world square in ADT cells (must be positive and finite).
 * @returns Dual-coordinate GeoJSON geometries and bounding boxes.
 * @throws Error when `sizeAdt` is non-positive/non-finite or when `lngLatPoints` has fewer points than `toolType` requires.
 */
export function buildAnnotationGeometry(
  toolType: AnnotationToolType,
  lngLatPoints: readonly LngLat[],
  sizeAdt: number,
): BuiltAnnotationGeometry {
  if (!Number.isFinite(sizeAdt) || sizeAdt <= 0) {
    throw new Error(`sizeAdt must be a positive finite number, got ${sizeAdt}`);
  }

  switch (toolType) {
    case "pin": {
      assertValidPoints(lngLatPoints, 1, toolType);
      const first = lngLatPoints[0]!;
      const lngLatCoord: Position2D = [first[0], first[1]];
      const worldCoord = toWorldPoint(lngLatCoord, sizeAdt);
      return {
        geometry: {
          lngLat: { type: "Point", coordinates: lngLatCoord },
          world: { type: "Point", coordinates: worldCoord },
        },
        bbox: {
          lngLat: computeBbox([lngLatCoord]),
          world: computeBbox([worldCoord]),
        },
      };
    }

    case "rect": {
      assertValidPoints(lngLatPoints, 2, toolType);
      const p0 = lngLatPoints[0]!;
      const p1 = lngLatPoints[1]!;
      const minLng = Math.min(p0[0], p1[0]);
      const maxLng = Math.max(p0[0], p1[0]);
      const minLat = Math.min(p0[1], p1[1]);
      const maxLat = Math.max(p0[1], p1[1]);

      const lngLatRing: Position2D[] = [
        [minLng, maxLat],
        [maxLng, maxLat],
        [maxLng, minLat],
        [minLng, minLat],
        [minLng, maxLat],
      ];
      const worldRing: Position2D[] = lngLatRing.map((pt) => toWorldPoint(pt, sizeAdt));

      return {
        geometry: {
          lngLat: { type: "Polygon", coordinates: [lngLatRing] },
          world: { type: "Polygon", coordinates: [worldRing] },
        },
        bbox: {
          lngLat: computeBbox(lngLatRing),
          world: computeBbox(worldRing),
        },
      };
    }

    case "polygon": {
      assertValidPoints(lngLatPoints, 3, toolType);
      const lngLatRing: Position2D[] = lngLatPoints.map((pt) => [pt[0], pt[1]]);
      const first = lngLatRing[0]!;
      const last = lngLatRing[lngLatRing.length - 1]!;
      if (first[0] !== last[0] || first[1] !== last[1]) {
        lngLatRing.push([first[0], first[1]]);
      }

      const worldRing: Position2D[] = lngLatRing.map((pt) => toWorldPoint(pt, sizeAdt));
      return {
        geometry: {
          lngLat: { type: "Polygon", coordinates: [lngLatRing] },
          world: { type: "Polygon", coordinates: [worldRing] },
        },
        bbox: {
          lngLat: computeBbox(lngLatRing),
          world: computeBbox(worldRing),
        },
      };
    }

    case "arrow": {
      assertValidPoints(lngLatPoints, 2, toolType);
      const tail = lngLatPoints[0]!;
      const head = lngLatPoints[1]!;
      const lngLatCoords: Position2D[] = [
        [tail[0], tail[1]],
        [head[0], head[1]],
      ];
      const worldCoords: Position2D[] = lngLatCoords.map((pt) => toWorldPoint(pt, sizeAdt));

      return {
        geometry: {
          lngLat: { type: "LineString", coordinates: lngLatCoords },
          world: { type: "LineString", coordinates: worldCoords },
        },
        bbox: {
          lngLat: computeBbox(lngLatCoords),
          world: computeBbox(worldCoords),
        },
      };
    }
  }
}

/**
 * Resolve intersected maps, continent-local ADT keys, terrain chunks (for small selections), and z8 pyramid tiles
 * underneath an annotation's world bounding box.
 *
 * @param toolType - Annotation tool type (`chunks` are always computed for `"pin"`, or when the world bbox spans at most 1x1 ADT).
 * @param bboxWorld - World bounding box `[minWorldX, minWorldY, maxWorldX, maxWorldY]` in ADT grid units.
 * @param sizeAdt - Side length of the world square in ADT cells (must be positive and finite).
 * @param maps - Placed continent maps whose footprints should be checked for intersection.
 * @returns Underneath maps, ADTs, chunks (when applicable), and deduplicated sorted z8 tile coordinates.
 * @throws Error when `sizeAdt` is non-positive/non-finite or `bboxWorld` contains non-finite numbers.
 */
export function resolveUnderneath(
  toolType: AnnotationToolType,
  bboxWorld: Bbox2D,
  sizeAdt: number,
  maps: readonly PlacedNamedMap[],
): AnnotationUnderneath {
  if (!Number.isFinite(sizeAdt) || sizeAdt <= 0) {
    throw new Error(`sizeAdt must be a positive finite number, got ${sizeAdt}`);
  }
  for (const value of bboxWorld) {
    if (!Number.isFinite(value)) {
      throw new Error("bboxWorld must contain only finite coordinates");
    }
  }

  const minWx = Math.min(bboxWorld[0], bboxWorld[2]);
  const maxWx = Math.max(bboxWorld[0], bboxWorld[2]);
  const minWy = Math.min(bboxWorld[1], bboxWorld[3]);
  const maxWy = Math.max(bboxWorld[1], bboxWorld[3]);

  const [rawWxStart, rawWxEnd] = cellRangeForInterval(minWx, maxWx);
  const [rawWyStart, rawWyEnd] = cellRangeForInterval(minWy, maxWy);

  const includeChunks = toolType === "pin" || (maxWx - minWx <= 1 + GRID_EPSILON && maxWy - minWy <= 1 + GRID_EPSILON);

  const underneathMaps: UnderneathMap[] = [];
  const chunks: UnderneathChunk[] = [];
  const sortedMaps = [...maps].sort((a, b) => a.id - b.id);

  for (const map of sortedMaps) {
    const mapMinWx = Math.max(0, map.worldX + map.adtMinX);
    const mapMaxWx = Math.min(sizeAdt - 1, map.worldX + map.adtMaxX);
    const mapMinWy = Math.max(0, map.worldY + map.adtMinY);
    const mapMaxWy = Math.min(sizeAdt - 1, map.worldY + map.adtMaxY);

    const ixMin = Math.max(rawWxStart, mapMinWx);
    const ixMax = Math.min(rawWxEnd, mapMaxWx);
    const iyMin = Math.max(rawWyStart, mapMinWy);
    const iyMax = Math.min(rawWyEnd, mapMaxWy);

    if (ixMin > ixMax || iyMin > iyMax) {
      continue;
    }

    const adtSet = new Set<string>();
    const intersectedAdts: Array<{ adt: string; wx: number; wy: number }> = [];

    for (let wx = ixMin; wx <= ixMax; wx += 1) {
      for (let wy = iyMin; wy <= iyMax; wy += 1) {
        const adtX = wx - map.worldX;
        const adtY = wy - map.worldY;
        const adt = `${adtX}_${adtY}`;
        if (!adtSet.has(adt)) {
          adtSet.add(adt);
          intersectedAdts.push({ adt, wx, wy });
        }
      }
    }

    const sortedAdts = Array.from(adtSet).sort();
    underneathMaps.push({
      id: map.id,
      internalName: map.internalName ?? String(map.id),
      adts: sortedAdts,
    });

    if (!includeChunks) {
      continue;
    }

    intersectedAdts.sort((a, b) => a.adt.localeCompare(b.adt));
    for (const { adt, wx, wy } of intersectedAdts) {
      const localMinX = Math.max(0, minWx - wx);
      const localMaxX = Math.min(1, maxWx - wx);
      const localMinY = Math.max(0, minWy - wy);
      const localMaxY = Math.min(1, maxWy - wy);

      const [rawCxStart, rawCxEnd] = cellRangeForInterval(localMinX * CHUNKS_PER_ADT, localMaxX * CHUNKS_PER_ADT);
      const [rawCyStart, rawCyEnd] = cellRangeForInterval(localMinY * CHUNKS_PER_ADT, localMaxY * CHUNKS_PER_ADT);

      const cxStart = clampInt(rawCxStart, 0, CHUNKS_PER_ADT - 1);
      const cxEnd = clampInt(Math.max(cxStart, rawCxEnd), cxStart, CHUNKS_PER_ADT - 1);
      const cyStart = clampInt(rawCyStart, 0, CHUNKS_PER_ADT - 1);
      const cyEnd = clampInt(Math.max(cyStart, rawCyEnd), cyStart, CHUNKS_PER_ADT - 1);

      for (let cx = cxStart; cx <= cxEnd; cx += 1) {
        for (let cy = cyStart; cy <= cyEnd; cy += 1) {
          chunks.push({ mapId: map.id, adt, cx, cy });
        }
      }
    }
  }

  const z8Scale = Z8_GRID_SIZE / sizeAdt;
  const [rawTxStart, rawTxEnd] = cellRangeForInterval(minWx * z8Scale, maxWx * z8Scale);
  const [rawTyStart, rawTyEnd] = cellRangeForInterval(minWy * z8Scale, maxWy * z8Scale);

  const txStart = clampInt(rawTxStart, 0, Z8_GRID_SIZE - 1);
  const txEnd = clampInt(Math.max(txStart, rawTxEnd), txStart, Z8_GRID_SIZE - 1);
  const tyStart = clampInt(rawTyStart, 0, Z8_GRID_SIZE - 1);
  const tyEnd = clampInt(Math.max(tyStart, rawTyEnd), tyStart, Z8_GRID_SIZE - 1);

  const z8Set = new Set<string>();
  for (let tx = txStart; tx <= txEnd; tx += 1) {
    for (let ty = tyStart; ty <= tyEnd; ty += 1) {
      z8Set.add(`8/${tx}/${ty}`);
    }
  }

  return {
    maps: underneathMaps,
    chunks,
    z8Tiles: Array.from(z8Set).sort(),
  };
}
