/**
 * Draw data of one walk cell: the pure conversion of a decoded `WWLK` tile to engine-frame arrays (route design part 05
 * section 6.1). Layers may import this module; the worker runs {@link buildWalkCell} after `parseWwlk`.
 *
 * This module is pure: no WebGPU, DOM or global reads.
 */

import { WWLK_SOURCE_NONE, WWLK_SOURCE_NOT_FOUND, type WwlkTile } from "../formats/wwlk.js";
import { adtOffsetToEnginePlane, clientZToEngineZ, type MapFrame } from "./client-frame.js";
import { bakedStructureHeight } from "./display-height.js";

/** `sourceKinds` value of a triangle with no placement by nature. */
export const SOURCE_KIND_NONE = 0;

/** `sourceKinds` value of a triangle whose placement was not found. */
export const SOURCE_KIND_NOT_FOUND = 4;

/** The decoded cell as the main thread receives it; every typed array is transferred. */
export interface WwlkCellPayload {
  readonly mapId: number;
  readonly wx: number;
  readonly wy: number;
  /** 512 x 512 classes, row 0 north; `null` for a `structuresOnly` decode. */
  readonly raster: Uint8Array | null;
  readonly surface: {
    /** Per vertex: x, y (engine units from the cell's north-west corner), `B`, `zEngine`. */
    readonly positions: Float32Array;
    /** Triangle indices into the vertices, 3 per triangle. */
    readonly indices: Uint32Array;
    /** Area id (1 to 8) per triangle, the code space of the raster. */
    readonly classes: Uint8Array;
    /** Per triangle: 0 none by nature, 1 wmo, 2 doodad, 3 m2, 4 not found. */
    readonly sourceKinds: Uint8Array;
  };
  /** Per link: end a (x, y, zEngine), end b (x, y, zEngine), cell-relative like the surface. */
  readonly links: Float32Array;
  readonly linkIds: Uint32Array;
  /** 1 when the link is bidirectional, else 0. */
  readonly linkBidirectional: Uint8Array;
  /** Lowest `B` over the surface vertices; 0 with no surface. */
  readonly bMin: number;
  /** Highest `B` over the surface vertices; 0 with no surface. */
  readonly bMax: number;
  /** Triangles whose placement was not found (`0xFFFF_FFFE`). */
  readonly withoutPlacement: number;
}

/**
 * Converts a decoded tile to draw data. Surface vertices are split so each `(vertex, source row)` pair has one vertex,
 * because `B` depends on the source row. A triangle without a source row takes `B = zEngine`.
 *
 * @param tile - The decoded file.
 * @param frame - Frame of the tile's map.
 * @param structuresOnly - Omit the raster.
 * @returns The payload.
 * @throws {RangeError} When the frame belongs to another map than the tile.
 * @throws {FrameError} When the tile's ADT is outside the frame's footprint or a coordinate is not finite.
 * @throws {RangeError} When a source row has non-finite placement inputs.
 */
export function buildWalkCell(tile: WwlkTile, frame: MapFrame, structuresOnly: boolean): WwlkCellPayload {
  const { header } = tile;
  if (frame.mapId !== header.mapId) {
    throw new RangeError(`frame is for map ${String(frame.mapId)}, tile for map ${String(header.mapId)}`);
  }
  const northWest = adtOffsetToEnginePlane(frame, header.ax, header.ay, 0, 0);
  const triangleCount = tile.areas.length;
  const vertexCount = tile.vertices.length / 3;
  const rowCount = tile.sourceRows.length;
  const noneSlot = rowCount;
  const notFoundSlot = rowCount + 1;

  const positions = new Float32Array(triangleCount * 3 * 4);
  const indices = new Uint32Array(triangleCount * 3);
  const sourceKinds = new Uint8Array(triangleCount);
  const remap = new Map<number, number>();
  let written = 0;
  let bMin = Infinity;
  let bMax = -Infinity;
  let withoutPlacement = 0;

  for (let t = 0; t < triangleCount; t += 1) {
    const source = tile.sources[t] as number;
    let slot = source;
    let kind: number = SOURCE_KIND_NONE;
    let row: WwlkTile["sourceRows"][number] | null = null;
    if (source === WWLK_SOURCE_NONE) {
      slot = noneSlot;
    } else if (source === WWLK_SOURCE_NOT_FOUND) {
      slot = notFoundSlot;
      kind = SOURCE_KIND_NOT_FOUND;
      withoutPlacement += 1;
    } else {
      row = tile.sourceRows[source] as WwlkTile["sourceRows"][number];
      kind = row.kind;
    }
    sourceKinds[t] = kind;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = tile.indices[t * 3 + corner] as number;
      const key = slot * vertexCount + vertex;
      let target = remap.get(key);
      if (target === undefined) {
        target = written;
        written += 1;
        remap.set(key, target);
        const south = tile.vertices[vertex * 3] as number;
        const east = tile.vertices[vertex * 3 + 1] as number;
        const zRaw = tile.vertices[vertex * 3 + 2] as number;
        const plane = adtOffsetToEnginePlane(frame, header.ax, header.ay, south, east);
        const zEngine = clientZToEngineZ(frame, zRaw);
        let b = zEngine;
        if (row !== null) {
          b = bakedStructureHeight(
            zRaw,
            {
              kind: row.kind === 1 ? "wmo" : row.kind === 2 ? "doodad" : "m2",
              positionZ: row.positionZ,
              boundsMaxZ: row.boundsMaxZ,
              extentYd: row.extentYd,
            },
            frame.displayBaselineZ,
          );
        }
        positions[target * 4] = plane.x - northWest.x;
        positions[target * 4 + 1] = plane.y - northWest.y;
        positions[target * 4 + 2] = b;
        positions[target * 4 + 3] = zEngine;
        bMin = Math.min(bMin, Math.fround(b));
        bMax = Math.max(bMax, Math.fround(b));
      }
      indices[t * 3 + corner] = target;
    }
  }

  const links = new Float32Array(tile.links.length * 6);
  const linkIds = new Uint32Array(tile.links.length);
  const linkBidirectional = new Uint8Array(tile.links.length);
  tile.links.forEach((link, i) => {
    const ends = [link.a, link.b] as const;
    ends.forEach((end, e) => {
      const plane = adtOffsetToEnginePlane(frame, header.ax, header.ay, end[0], end[1]);
      links[i * 6 + e * 3] = plane.x - northWest.x;
      links[i * 6 + e * 3 + 1] = plane.y - northWest.y;
      links[i * 6 + e * 3 + 2] = clientZToEngineZ(frame, end[2]);
    });
    linkIds[i] = link.linkId;
    linkBidirectional[i] = link.bidirectional ? 1 : 0;
  });

  const hasSurface = written > 0;
  return {
    mapId: header.mapId,
    wx: header.wx,
    wy: header.wy,
    raster: structuresOnly ? null : tile.raster,
    surface: {
      positions: positions.slice(0, written * 4),
      indices,
      classes: tile.areas.slice(),
      sourceKinds,
    },
    links,
    linkIds,
    linkBidirectional,
    bMin: hasSurface ? bMin : 0,
    bMax: hasSurface ? bMax : 0,
    withoutPlacement,
  };
}
