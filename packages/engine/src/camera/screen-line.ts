/**
 * Screen-space line helpers shared by the route and walkability overlays. Each function is the TypeScript mirror of
 * the function of the same duty in `screen-line.wgsl`; keep the two line for line identical in their formulas.
 *
 * Positions are clip-space `[x, y, z, w]` tuples. This module is pure.
 */

/** A clip-space position `[x, y, z, w]`. */
export type ClipPosition = readonly [number, number, number, number];

/** A two-component vector, in pixels unless stated otherwise. */
export type Vec2 = readonly [number, number];

/** Smallest clip `w` a line end keeps; ends behind it are moved along the segment to this value. */
const NEAR_W = 1e-4;

/** Segments shorter than this many pixels use the direction `(1, 0)`. */
const MIN_SEGMENT_PX = 1e-6;

/**
 * Throws when any number is not finite.
 *
 * @param values - Named values to check.
 * @throws {RangeError} When a value is `NaN` or infinite.
 */
function assertFinite(values: Readonly<Record<string, number>>): void {
  for (const [name, value] of Object.entries(values)) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${name} must be a finite number, got ${String(value)}`);
    }
  }
}

/**
 * Converts a line width in pixels to half a width in world yards at a clip depth: `(widthPx / 2) * 2 * w / (P11 *
 * viewportHeightPx)`.
 *
 * @param widthPx - Line width in pixels; must be above `0`.
 * @param clipW - Clip-space `w` of the point (its view depth).
 * @param p11 - Element `[1][1]` of the projection matrix; must be above `0`.
 * @param viewportHeightPx - Viewport height in pixels; must be above `0`.
 * @returns Half the line width in yards.
 * @throws {RangeError} When an input is not finite, or `widthPx`, `p11` or `viewportHeightPx` is not above `0`.
 */
export function screenLineHalfWidthYards(
  widthPx: number,
  clipW: number,
  p11: number,
  viewportHeightPx: number,
): number {
  assertFinite({ widthPx, clipW, p11, viewportHeightPx });
  if (widthPx <= 0 || p11 <= 0 || viewportHeightPx <= 0) {
    throw new RangeError("widthPx, p11 and viewportHeightPx must be above 0");
  }
  return ((widthPx / 2) * 2 * clipW) / (p11 * viewportHeightPx);
}

/**
 * Moves the end of a segment that lies behind the near side to `w = NEAR_W`, along the segment.
 *
 * @param inside - The end with `w >= NEAR_W`.
 * @param behind - The end with `w < NEAR_W`.
 * @returns The clipped position of `behind`.
 */
function clipToNear(inside: ClipPosition, behind: ClipPosition): ClipPosition {
  const t = (NEAR_W - behind[3]) / (inside[3] - behind[3]);
  return [
    behind[0] + t * (inside[0] - behind[0]),
    behind[1] + t * (inside[1] - behind[1]),
    behind[2] + t * (inside[2] - behind[2]),
    NEAR_W,
  ];
}

/**
 * Computes the clip position of one corner of a line segment quad: the end point offset perpendicular to the screen
 * direction by `side * widthPx / 2` pixels and outward along it by `widthPx / 2` pixels (room for the round cap).
 *
 * An end with `w < 1e-4` is first moved along the segment to `w = 1e-4`. A segment with both ends below that returns
 * `p0` unchanged (culled), so a line behind the camera never extrudes from a divided-by-zero point. A segment shorter
 * than `1e-6` pixels uses the direction `(1, 0)`.
 *
 * @param p0 - Clip position of the first end.
 * @param p1 - Clip position of the second end.
 * @param end - `0` for the corner at `p0`, `1` for the corner at `p1`.
 * @param side - `-1` or `1`: which side of the line.
 * @param widthPx - Line width in pixels; must be above `0`.
 * @param viewportPx - Viewport `[width, height]` in pixels; both must be above `0`.
 * @returns Clip position of the corner.
 * @throws {RangeError} When an input is not finite, `widthPx` is not above `0` or a viewport side is not above `0`.
 */
export function screenLineCorner(
  p0: ClipPosition,
  p1: ClipPosition,
  end: number,
  side: number,
  widthPx: number,
  viewportPx: Vec2,
): ClipPosition {
  assertFinite({
    p0x: p0[0],
    p0y: p0[1],
    p0z: p0[2],
    p0w: p0[3],
    p1x: p1[0],
    p1y: p1[1],
    p1z: p1[2],
    p1w: p1[3],
    end,
    side,
    widthPx,
    viewportWidthPx: viewportPx[0],
    viewportHeightPx: viewportPx[1],
  });
  if (widthPx <= 0 || viewportPx[0] <= 0 || viewportPx[1] <= 0) {
    throw new RangeError("widthPx and both viewport sides must be above 0");
  }
  const p0Behind = p0[3] < NEAR_W;
  const p1Behind = p1[3] < NEAR_W;
  if (p0Behind && p1Behind) {
    return p0;
  }
  const a = p0Behind ? clipToNear(p1, p0) : p0;
  const b = p1Behind ? clipToNear(p0, p1) : p1;

  const halfViewportX = viewportPx[0] / 2;
  const halfViewportY = viewportPx[1] / 2;
  const deltaX = (b[0] / b[3] - a[0] / a[3]) * halfViewportX;
  const deltaY = (b[1] / b[3] - a[1] / a[3]) * halfViewportY;
  const lengthPx = Math.hypot(deltaX, deltaY);
  const isDegenerate = lengthPx < MIN_SEGMENT_PX;
  const dirX = isDegenerate ? 1 : deltaX / lengthPx;
  const dirY = isDegenerate ? 0 : deltaY / lengthPx;

  const halfWidthPx = widthPx / 2;
  const outward = end < 0.5 ? -1 : 1;
  const offsetX = side * halfWidthPx * -dirY + outward * halfWidthPx * dirX;
  const offsetY = side * halfWidthPx * dirX + outward * halfWidthPx * dirY;

  const base = end < 0.5 ? a : b;
  return [
    base[0] + (offsetX / halfViewportX) * base[3],
    base[1] + (offsetY / halfViewportY) * base[3],
    base[2],
    base[3],
  ];
}

/**
 * Coverage of a segment with round caps at a point in the segment's local frame.
 *
 * @param localPx - Point in pixels: `x` along the segment from `p0`, `y` across it.
 * @param lengthPx - Segment length in pixels.
 * @param halfWidthPx - Half the line width in pixels.
 * @returns `1` when the point lies in the body (`0 <= x <= lengthPx`, `abs(y) <= halfWidthPx`) or within
 * `halfWidthPx` of either end point, else `0`.
 * @throws {RangeError} When an input is not finite, `lengthPx` is negative or `halfWidthPx` is not above `0`.
 */
export function screenLineCapCoverage(localPx: Vec2, lengthPx: number, halfWidthPx: number): number {
  assertFinite({ localX: localPx[0], localY: localPx[1], lengthPx, halfWidthPx });
  if (lengthPx < 0 || halfWidthPx <= 0) {
    throw new RangeError("lengthPx must not be negative and halfWidthPx must be above 0");
  }
  const isInBody = localPx[0] >= 0 && localPx[0] <= lengthPx && Math.abs(localPx[1]) <= halfWidthPx;
  const distanceToStart = Math.hypot(localPx[0], localPx[1]);
  const distanceToEnd = Math.hypot(localPx[0] - lengthPx, localPx[1]);
  const isInCap = distanceToStart <= halfWidthPx || distanceToEnd <= halfWidthPx;
  return isInBody || isInCap ? 1 : 0;
}

/**
 * Dash pattern value at a cumulative arc length. Continuous across segments because the arc length is cumulative.
 *
 * @param arcPx - Cumulative arc length in pixels along the whole line.
 * @param dashPx - Length of a dash in pixels.
 * @param gapPx - Length of a gap in pixels; `dashPx + gapPx` must be above `0`.
 * @returns `1` when `arcPx mod (dashPx + gapPx) < dashPx`, else `0`.
 * @throws {RangeError} When an input is not finite or `dashPx + gapPx` is not above `0`.
 */
export function screenLineDash(arcPx: number, dashPx: number, gapPx: number): number {
  assertFinite({ arcPx, dashPx, gapPx });
  const period = dashPx + gapPx;
  if (period <= 0) {
    throw new RangeError("dashPx + gapPx must be above 0");
  }
  const phase = arcPx - period * Math.floor(arcPx / period);
  return phase < dashPx ? 1 : 0;
}
