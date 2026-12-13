/**
 * Client world frame F to engine plane conversions.
 *
 * Frame F is per map: `x` north, `y` west, `z` up, raw yards, origin at the north-west corner of ADT (32, 32). The
 * engine plane is shared by every map: `x` east, `y` south, yards from the north-west corner of world cell (0, 0).
 * This module is pure: no WebGPU, DOM or global reads. Nothing else converts frame F.
 */

import { CELL_SIZE_YARDS, WORLD_CELLS_PER_AXIS } from "./world-grid.js";

/** Edge length of one ADT in yards (`1600 / 3`), the single value of `CELL_SIZE_YARDS`. */
export const TILE_YD = CELL_SIZE_YARDS;

/** Yards from the frame F origin to the north and west edges of a map's ADT grid (`32 * TILE_YD`). */
export const HALF_MAP_YD = 32 * TILE_YD;

/** ADT index of the frame F origin. */
const ORIGIN_ADT = 32;

/** Placement of one map on the engine plane, from `GET /api/maps`. */
export interface MapFrame {
  readonly mapId: number;
  /** `MapDto.worldX`: world column of the map's ADT (0, 0). */
  readonly worldX: number;
  /** `MapDto.worldY`: world row of the map's ADT (0, 0). */
  readonly worldY: number;
  /** Inclusive ADT bounds in the map's own numbering. */
  readonly footprint: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  };
  /** Yards subtracted from F z. */
  readonly displayBaselineZ: number;
}

/** A point in frame F on one map. */
export interface ClientPoint {
  readonly mapId: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** A point on the engine plane, yards: x east, y south from the world north-west corner. */
export interface EnginePlanePoint {
  readonly x: number;
  readonly y: number;
}

/** Error of this module; `problems` lists every problem found. */
export class FrameError extends Error {
  readonly code: "invalid-frame" | "non-finite";
  readonly problems: readonly string[];

  /**
   * Builds the error with its message from the problems.
   *
   * @param code - Error class.
   * @param problems - Every problem found, at least one.
   */
  constructor(code: "invalid-frame" | "non-finite", problems: readonly string[]) {
    super(`${code}: ${problems.join("; ")}`);
    this.name = "FrameError";
    this.code = code;
    this.problems = problems;
  }
}

/** Inclusive world-cell rectangle of a frame on the engine grid. */
interface CellRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/**
 * Returns the world-cell rectangle of a frame.
 *
 * @param frame - Map frame.
 * @returns The world cells the footprint covers, inclusive.
 */
function cellRect(frame: MapFrame): CellRect {
  const { footprint, worldX, worldY } = frame;
  return {
    minX: footprint.minX + worldX,
    maxX: footprint.maxX + worldX,
    minY: footprint.minY + worldY,
    maxY: footprint.maxY + worldY,
  };
}

/**
 * Lists the problems of one frame on its own.
 *
 * @param frame - Frame to check.
 * @returns Problem messages, empty when the frame is valid.
 */
function frameProblems(frame: MapFrame): string[] {
  const problems: string[] = [];
  const label = `map ${frame.mapId}`;
  const { footprint } = frame;
  const numbers: readonly [string, number][] = [
    ["mapId", frame.mapId],
    ["worldX", frame.worldX],
    ["worldY", frame.worldY],
    ["footprint.minX", footprint.minX],
    ["footprint.maxX", footprint.maxX],
    ["footprint.minY", footprint.minY],
    ["footprint.maxY", footprint.maxY],
    ["displayBaselineZ", frame.displayBaselineZ],
  ];
  let allFinite = true;
  for (const [name, value] of numbers) {
    if (!Number.isFinite(value)) {
      allFinite = false;
      problems.push(`${label}: ${name} is not finite`);
    }
  }
  if (!allFinite) {
    return problems;
  }
  if (footprint.minX > footprint.maxX || footprint.minY > footprint.maxY) {
    problems.push(`${label}: footprint is inverted`);
    return problems;
  }
  const rect = cellRect(frame);
  const last = WORLD_CELLS_PER_AXIS - 1;
  const isInsideGrid = rect.minX >= 0 && rect.maxX <= last && rect.minY >= 0 && rect.maxY <= last;
  if (!isInsideGrid) {
    problems.push(`${label}: footprint leaves the ${WORLD_CELLS_PER_AXIS} x ${WORLD_CELLS_PER_AXIS} grid`);
  }
  return problems;
}

/** Validated, immutable table of map frames. */
export class MapFrameTable {
  private readonly byId = new Map<number, MapFrame>();
  private readonly frames: readonly MapFrame[];

  /**
   * Validates the frames and builds the table.
   *
   * @param frames - One frame per map id.
   * @throws {FrameError} `invalid-frame` with every problem: duplicate ids, non-finite values, inverted
   *   footprints, footprints that overlap on the engine plane or leave the 128 x 128 grid.
   */
  constructor(frames: readonly MapFrame[]) {
    const problems: string[] = [];
    const valid: MapFrame[] = [];
    const seen = new Set<number>();
    for (const frame of frames) {
      if (seen.has(frame.mapId)) {
        problems.push(`map ${frame.mapId}: duplicate id`);
        continue;
      }
      seen.add(frame.mapId);
      const own = frameProblems(frame);
      problems.push(...own);
      if (own.length === 0) {
        valid.push(frame);
      }
    }
    for (let i = 0; i < valid.length; i += 1) {
      const a = cellRect(valid[i] as MapFrame);
      for (let j = i + 1; j < valid.length; j += 1) {
        const b = cellRect(valid[j] as MapFrame);
        const overlaps = a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;
        if (overlaps) {
          problems.push(`maps ${(valid[i] as MapFrame).mapId} and ${(valid[j] as MapFrame).mapId}: footprints overlap`);
        }
      }
    }
    if (problems.length > 0) {
      throw new FrameError("invalid-frame", problems);
    }
    this.frames = Object.freeze(
      frames.map((frame) => Object.freeze({ ...frame, footprint: Object.freeze({ ...frame.footprint }) })),
    );
    for (const frame of this.frames) {
      this.byId.set(frame.mapId, frame);
    }
  }

  /**
   * Looks a frame up by map id.
   *
   * @param mapId - Map id.
   * @returns The frame, or `null`.
   */
  get(mapId: number): MapFrame | null {
    return this.byId.get(mapId) ?? null;
  }

  /**
   * Finds the map whose footprint holds an engine-plane point.
   *
   * @param x - Engine-plane x.
   * @param y - Engine-plane y.
   * @returns The map whose footprint holds the point, or `null`.
   */
  mapAt(x: number, y: number): MapFrame | null {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    for (const frame of this.frames) {
      const rect = cellRect(frame);
      const isInside =
        x >= rect.minX * TILE_YD &&
        x < (rect.maxX + 1) * TILE_YD &&
        y >= rect.minY * TILE_YD &&
        y < (rect.maxY + 1) * TILE_YD;
      if (isInside) {
        return frame;
      }
    }
    return null;
  }
}

/**
 * F XY to engine plane: `x = (32 + worldX) * TILE_YD - y`, `y = (32 + worldY) * TILE_YD - x`.
 *
 * @param frame - Frame of the map the point is on.
 * @param x - F x (north), yards.
 * @param y - F y (west), yards.
 * @returns The engine-plane point.
 * @throws {FrameError} `non-finite`.
 */
export function clientToEnginePlane(frame: MapFrame, x: number, y: number): EnginePlanePoint {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new FrameError("non-finite", [`point (${x}, ${y}) is not finite`]);
  }
  return {
    x: (ORIGIN_ADT + frame.worldX) * TILE_YD - y,
    y: (ORIGIN_ADT + frame.worldY) * TILE_YD - x,
  };
}

/**
 * F z to engine Z: `z - displayBaselineZ`, not clamped.
 *
 * @param frame - Frame of the map the point is on.
 * @param z - F z, yards.
 * @returns Engine Z, yards.
 * @throws {FrameError} `non-finite`.
 */
export function clientZToEngineZ(frame: MapFrame, z: number): number {
  if (!Number.isFinite(z)) {
    throw new FrameError("non-finite", [`z ${z} is not finite`]);
  }
  return z - frame.displayBaselineZ;
}

/**
 * Engine plane to F XY on the map whose footprint holds the point.
 *
 * @param table - Frame table.
 * @param x - Engine-plane x.
 * @param y - Engine-plane y.
 * @returns `{ mapId, x, y }`, or `null` outside every footprint.
 */
export function enginePlaneToClient(table: MapFrameTable, x: number, y: number): Omit<ClientPoint, "z"> | null {
  const frame = table.mapAt(x, y);
  if (frame === null) {
    return null;
  }
  return {
    mapId: frame.mapId,
    x: (ORIGIN_ADT + frame.worldY) * TILE_YD - y,
    y: (ORIGIN_ADT + frame.worldX) * TILE_YD - x,
  };
}

/**
 * A stored south and east offset of one ADT to the engine plane: `x = wx * TILE_YD + east`,
 * `y = wy * TILE_YD + south`, with `(wx, wy) = (worldX + ax, worldY + ay)`.
 *
 * @param frame - Frame of the map the ADT is on.
 * @param ax - ADT column in the map's own numbering.
 * @param ay - ADT row in the map's own numbering.
 * @param south - Yards south of the ADT's north edge.
 * @param east - Yards east of the ADT's west edge.
 * @returns The engine-plane point.
 * @throws {FrameError} `non-finite`, or `invalid-frame` when `(ax, ay)` is outside the frame's footprint.
 */
export function adtOffsetToEnginePlane(
  frame: MapFrame,
  ax: number,
  ay: number,
  south: number,
  east: number,
): EnginePlanePoint {
  const values = [ax, ay, south, east];
  if (!values.every((value) => Number.isFinite(value))) {
    throw new FrameError("non-finite", [`offset input (${values.join(", ")}) is not finite`]);
  }
  const { footprint } = frame;
  const isInside = ax >= footprint.minX && ax <= footprint.maxX && ay >= footprint.minY && ay <= footprint.maxY;
  if (!isInside) {
    throw new FrameError("invalid-frame", [`map ${frame.mapId}: ADT (${ax}, ${ay}) is outside the footprint`]);
  }
  return {
    x: (frame.worldX + ax) * TILE_YD + east,
    y: (frame.worldY + ay) * TILE_YD + south,
  };
}
