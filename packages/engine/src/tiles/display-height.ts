/**
 * Display height of structure points: the buildings rule of the importer (`buildings.py`) in TypeScript.
 *
 * This module is pure: no WebGPU, DOM or global reads.
 */

import { tiltFactorFromPitch } from "../camera/projection.js";
import { TERRAIN_EXAGGERATION } from "./terrain-grid.js";

/** Kind of the source row of a surface triangle. */
export type StructureSourceKind = "wmo" | "doodad" | "m2";

/** Display-height inputs of one source row, raw frame F. */
export interface PlacementHeightInputs {
  readonly kind: StructureSourceKind;
  /** Placement z, raw F. */
  readonly positionZ: number;
  /** MODF `bounds_max` z, raw F; NaN when absent (M2). */
  readonly boundsMaxZ: number;
  /** Horizontal extent of the stored MODF AABB; NaN when absent (M2). */
  readonly extentYd: number;
}

/** Lowest baked height, `MIN_BUILDING_Z_YARDS` of `buildings.py`. */
export const MIN_BUILDING_Z_YARDS = -10;

/** `TERRAIN_EXAGGERATION_COMPENSATION` of `buildings.py`. */
export const COMPENSATION = 0.55;

/** `MEGA_WMO_EXTENT_YARDS` of `buildings.py`. */
export const MEGA_WMO_EXTENT_YARDS = 250;

/** Displayed scale under which the terrain shader draws flat (`flat_mode`). */
const FLAT_SCALE = 1e-4;

/**
 * Baked-frame height `B` of a structure point, the buildings rule: `posZ = positionZ - baseline`;
 * `zRel = z - baseline`; mega when kind is `wmo` or `doodad` and `extentYd >= 250`. Non-mega: when `posZ < 0`,
 * `zRel += -posZ` and `anchor = 0`, else `anchor = posZ`; `zRel = max(zRel, -10)`;
 * `B = zRel > anchor ? anchor + (zRel - anchor) / 0.55 : zRel`. Mega: when `posZ < 0` and
 * `boundsMaxZ - baseline < 0`, `zRel += -posZ`; `B = max(zRel, -10)`.
 *
 * @param z - Point z, raw F.
 * @param inputs - Placement values of the source row.
 * @param baseline - Display baseline of the map, yards.
 * @returns `B`, yards.
 * @throws {RangeError} When `z`, `positionZ` or `baseline` is not finite, or a WMO row has a non-finite `extentYd`.
 */
export function bakedStructureHeight(z: number, inputs: PlacementHeightInputs, baseline: number): number {
  const errors: string[] = [];
  if (!Number.isFinite(z)) {
    errors.push(`z ${z}`);
  }
  if (!Number.isFinite(inputs.positionZ)) {
    errors.push(`positionZ ${inputs.positionZ}`);
  }
  if (!Number.isFinite(baseline)) {
    errors.push(`baseline ${baseline}`);
  }
  if (inputs.kind === "wmo" && !Number.isFinite(inputs.extentYd)) {
    errors.push(`extentYd ${inputs.extentYd}`);
  }
  if (errors.length > 0) {
    throw new RangeError(`non-finite input: ${errors.join(", ")}`);
  }
  const posZ = inputs.positionZ - baseline;
  let zRel = z - baseline;
  const isMega = inputs.kind !== "m2" && inputs.extentYd >= MEGA_WMO_EXTENT_YARDS;
  if (isMega) {
    const hasBasinBounds = inputs.boundsMaxZ - baseline < 0;
    if (posZ < 0 && hasBasinBounds) {
      zRel += -posZ;
    }
    return Math.max(zRel, MIN_BUILDING_Z_YARDS);
  }
  let anchor = posZ;
  if (posZ < 0) {
    zRel += -posZ;
    anchor = 0;
  }
  zRel = Math.max(zRel, MIN_BUILDING_Z_YARDS);
  const isAboveAnchor = zRel > anchor;
  return isAboveAnchor ? anchor + (zRel - anchor) / COMPENSATION : zRel;
}

/**
 * Displayed Z of `B` at a pitch: `TERRAIN_EXAGGERATION * tiltFactorFromPitch(pitchDeg) * B`, 0 when the scale is
 * below the terrain shader's flat threshold.
 *
 * @param b - Baked-frame height, yards.
 * @param pitchDeg - Camera pitch in degrees.
 * @returns Displayed Z, yards.
 * @throws {RangeError} When `b` or `pitchDeg` is not finite.
 */
export function displayedZ(b: number, pitchDeg: number): number {
  if (!Number.isFinite(b)) {
    throw new RangeError(`b must be finite, got ${b}`);
  }
  const scale = TERRAIN_EXAGGERATION * tiltFactorFromPitch(pitchDeg);
  if (scale < FLAT_SCALE) {
    return 0;
  }
  return scale * b;
}
