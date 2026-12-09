/**
 * Camera geometry: eye, basis, projection and the screen-to-world and world-to-screen mappings.
 *
 * The camera looks at the centre of the view on the ground (height 0). `bearingDeg` is counter-clockwise from north, so
 * at bearing 0 north is up and east is right. `pitchDeg` tilts the camera away from straight down, toward the top of
 * the screen. The eye is placed on the line through the centre, at the camera distance from `projection.ts`.
 *
 * World axes: `x` east, `y` south, `z` up. The basis rows of the view are `right`, `up` and `back` (toward the viewer).
 * These three vectors do not form a right-handed frame in this axis order. Culling and winding are the renderer's
 * concern; the screen image is correct (north up, east right at bearing 0).
 *
 * Real-time rendering (RTC): {@link eyeRelativeViewProjection} is applied to `position - eye`, which the caller computes
 * in float64 before the cast to float32.
 *
 * This module is pure.
 */

import {
  mat4FromBasisRows,
  mat4Multiply,
  mat4ReversedZPerspective,
  type Vec3,
  vec3,
  vec3Add,
  vec3Dot,
  vec3Scale,
  vec3Sub,
} from "./matrix.js";
import { MAX_PITCH_DEG } from "./constants.js";
import {
  cameraDistanceYards,
  focalLengthPx,
  nearPlaneYards,
  pixelsPerYardForZoom,
  tanHalfFovForTilt,
  tiltFactorFromPitch,
} from "./projection.js";
import { assertViewport, type CameraState, type ViewportSize } from "./state.js";
import { extractFrustumPlanes } from "./frustum.js";

/** Result of a screen projection: pixel position and the reversed-Z depth of the point. */
export interface ScreenPoint {
  /** Horizontal pixel position, `0` at the left edge. */
  readonly x: number;
  /** Vertical pixel position, `0` at the top edge. */
  readonly y: number;
  /** Reversed-Z depth in `(0, 1]`: 1 on the near plane, approaching 0 far away. */
  readonly depth: number;
}

/** Derived camera geometry for one state and viewport. Built by {@link computeCameraGeometry}. */
export interface CameraGeometry {
  /** Eye position in world yards (float64). */
  readonly eye: Vec3;
  /** Point the camera looks at: the centre of the view on the ground. */
  readonly target: Vec3;
  /** Camera right axis in world coordinates. */
  readonly right: Vec3;
  /** Camera up axis in world coordinates. */
  readonly up: Vec3;
  /** Camera back axis (toward the viewer) in world coordinates. */
  readonly back: Vec3;
  /** Viewport the geometry was built for. */
  readonly viewport: ViewportSize;
  /** Tilt factor in `[0, 1]`. */
  readonly tilt: number;
  /** Half-angle tangent of the vertical field of view. */
  readonly tanHalfFov: number;
  /** Vertical field of view in radians. */
  readonly fovYRad: number;
  /** Focal length in pixels of the viewport. */
  readonly focalPx: number;
  /** Distance from the eye to the centre of the view, in yards. */
  readonly distanceYards: number;
  /** Near plane distance in yards. */
  readonly nearYards: number;
  /** Screen scale at the centre of the view, in pixels per yard. */
  readonly pixelsPerYard: number;
}

/**
 * Builds the camera geometry for a state and viewport.
 *
 * @param state - Camera state. A pitch outside `0..60` is clamped.
 * @param viewport - Drawing surface size in pixels.
 * @returns The geometry: eye, basis, distance, near plane and scales.
 * @throws {RangeError} When the viewport or the state is not finite or not positive.
 */
export function computeCameraGeometry(state: CameraState, viewport: ViewportSize): CameraGeometry {
  assertViewport(viewport);
  const pitchDeg = Math.min(MAX_PITCH_DEG, Math.max(0, state.pitchDeg));
  const bearing = (state.bearingDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const tilt = tiltFactorFromPitch(pitchDeg);

  // Horizontal screen-up (top of screen) and screen-right, in the world XY plane.
  const top = vec3(Math.sin(bearing), -Math.cos(bearing), 0);
  const right = vec3(Math.cos(bearing), Math.sin(bearing), 0);
  const up = vec3Add(vec3Scale(top, Math.cos(pitch)), vec3(0, 0, Math.sin(pitch)));
  const back = vec3Add(vec3Scale(top, -Math.sin(pitch)), vec3(0, 0, Math.cos(pitch)));

  const target = vec3(state.centerX, state.centerY, 0);
  const distanceYards = cameraDistanceYards(state.zoom, viewport.heightPx, tilt);
  const eye = vec3Add(target, vec3Scale(back, distanceYards));
  const tanHalfFov = tanHalfFovForTilt(tilt);

  return {
    eye,
    target,
    right,
    up,
    back,
    viewport,
    tilt,
    tanHalfFov,
    fovYRad: 2 * Math.atan(tanHalfFov),
    focalPx: focalLengthPx(viewport.heightPx, tilt),
    distanceYards,
    nearYards: nearPlaneYards(distanceYards),
    pixelsPerYard: pixelsPerYardForZoom(state.zoom),
  };
}

/**
 * Returns the rotation part of the view matrix. It maps eye-relative offsets to view coordinates. Its translation is
 * zero because the eye is subtracted in float64 before the matrix is applied.
 *
 * @param geometry - Camera geometry.
 * @returns A column-major 4 x 4 matrix.
 */
export function viewRotation(geometry: CameraGeometry): Float64Array {
  return mat4FromBasisRows(geometry.right, geometry.up, geometry.back);
}

/**
 * Returns the reversed-Z projection of the camera.
 *
 * @param geometry - Camera geometry.
 * @returns A column-major 4 x 4 projection matrix, depth in `[0, 1]`.
 */
export function projectionMatrix(geometry: CameraGeometry): Float64Array {
  return mat4ReversedZPerspective(
    geometry.fovYRad,
    geometry.viewport.widthPx / geometry.viewport.heightPx,
    geometry.nearYards,
  );
}

/**
 * Returns the view-projection matrix relative to an origin (RTC). The translation column is computed in float64 as
 * `R * (origin - eye)`, so applying the matrix to `position - origin` (a small offset for a tile) gives the same clip
 * position as applying the eye-relative matrix to `position - eye`, without float32 world coordinates.
 *
 * @param geometry - Camera geometry.
 * @param origin - Origin in world yards. For a tile, its north-west corner at height 0.
 * @returns A column-major 4 x 4 matrix in float64. Cast it to float32 after this call.
 */
export function originRelativeViewProjection(geometry: CameraGeometry, origin: Vec3): Float64Array {
  const view = mat4FromBasisRows(geometry.right, geometry.up, geometry.back);
  const offset = vec3Sub(origin, geometry.eye);
  view[12] = vec3Dot(geometry.right, offset);
  view[13] = vec3Dot(geometry.up, offset);
  view[14] = vec3Dot(geometry.back, offset);
  return mat4Multiply(projectionMatrix(geometry), view);
}

/**
 * Returns the view-projection matrix relative to the eye: apply it to `position - eye`, computed in float64.
 *
 * @param geometry - Camera geometry.
 * @returns A column-major 4 x 4 matrix in float64.
 */
export function eyeRelativeViewProjection(geometry: CameraGeometry): Float64Array {
  return originRelativeViewProjection(geometry, geometry.eye);
}

/**
 * Returns the six frustum planes of the view in world coordinates, for the tile selector.
 *
 * @param geometry - Camera geometry.
 * @returns 24 floats: `(nx, ny, nz, d)` for left, right, bottom, top, near and far. A point `p` is inside a plane when
 * `nx*x + ny*y + nz*z + d >= 0`.
 */
export function worldFrustumPlanes(geometry: CameraGeometry): Float64Array {
  return extractFrustumPlanes(eyeRelativeViewProjection(geometry), geometry.eye);
}

/**
 * Projects a world point to the screen.
 *
 * @param geometry - Camera geometry.
 * @param point - World point in yards.
 * @returns The pixel position and depth, or `null` when the point is on or behind the eye's near plane.
 */
export function projectWorldPoint(geometry: CameraGeometry, point: Vec3): ScreenPoint | null {
  const q = vec3Sub(point, geometry.eye);
  const vx = vec3Dot(geometry.right, q);
  const vy = vec3Dot(geometry.up, q);
  const depthDistance = -vec3Dot(geometry.back, q);
  if (depthDistance <= geometry.nearYards) {
    return null;
  }
  const ndcX = vx / (geometry.tanHalfFov * (geometry.viewport.widthPx / geometry.viewport.heightPx) * depthDistance);
  const ndcY = vy / (geometry.tanHalfFov * depthDistance);
  return {
    x: ((ndcX + 1) / 2) * geometry.viewport.widthPx,
    y: ((1 - ndcY) / 2) * geometry.viewport.heightPx,
    depth: geometry.nearYards / depthDistance,
  };
}

/**
 * Finds the ground point (height 0) under a pixel.
 *
 * @param geometry - Camera geometry.
 * @param pixelX - Horizontal pixel position, `0` at the left edge.
 * @param pixelY - Vertical pixel position, `0` at the top edge.
 * @returns The ground point in world yards, or `null` when the ray does not reach the ground (the pixel is above the
 * horizon).
 */
export function screenToGround(geometry: CameraGeometry, pixelX: number, pixelY: number): Vec3 | null {
  const ndcX = (2 * pixelX) / geometry.viewport.widthPx - 1;
  const ndcY = 1 - (2 * pixelY) / geometry.viewport.heightPx;
  const forward = vec3Scale(geometry.back, -1);
  const aspect = geometry.viewport.widthPx / geometry.viewport.heightPx;
  const dir = vec3Add(
    forward,
    vec3Add(
      vec3Scale(geometry.right, ndcX * geometry.tanHalfFov * aspect),
      vec3Scale(geometry.up, ndcY * geometry.tanHalfFov),
    ),
  );
  if (dir.z >= 0) {
    return null;
  }
  const t = -geometry.eye.z / dir.z;
  if (!(t > 0)) {
    return null;
  }
  return vec3Add(geometry.eye, vec3Scale(dir, t));
}
