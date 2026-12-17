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
  mat4Invert,
  mat4Multiply,
  mat4TransformPoint,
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

/** Cached entry for {@link computeCameraGeometry}, keyed by scalar camera state and viewport dimensions. */
interface GeometryCacheEntry {
  /** Cached centre X in yards. */
  readonly centerX: number;
  /** Cached centre Y in yards. */
  readonly centerY: number;
  /** Cached zoom level. */
  readonly zoom: number;
  /** Cached raw bearing in degrees. */
  readonly bearingDeg: number;
  /** Cached raw pitch in degrees. */
  readonly pitchDeg: number;
  /** Cached viewport width in pixels. */
  readonly widthPx: number;
  /** Cached viewport height in pixels. */
  readonly heightPx: number;
  /** Derived geometry for this key. */
  readonly geometry: CameraGeometry;
}

/** Lazy derived matrices and frustum planes cached per {@link CameraGeometry} instance. */
interface DerivedGeometryCache {
  /** Cached reversed-Z projection matrix. */
  projection: Float64Array | undefined;
  /** Cached view rotation matrix. */
  viewRotation: Float64Array | undefined;
  /** Cached eye-relative view-projection matrix (`projection * viewRotation`). */
  eyeRelativeVP: Float64Array | undefined;
  /** Cached world-space frustum planes (24 floats). */
  frustumPlanes: Float64Array | undefined;
}

/** Maximum number of recent `(state, viewport)` geometries kept in the small ring cache. */
const GEOMETRY_CACHE_CAPACITY = 4;

/** Recent geometry cache entries, most recently inserted at the end or rotated on replacement. */
const geometryCache: GeometryCacheEntry[] = [];

/** Next eviction index when {@link geometryCache} is full. */
let geometryCacheNext = 0;

/** Per-geometry derived matrices and frustum planes. Automatically reclaimed when a geometry is GC'd. */
const derivedByGeometry = new WeakMap<CameraGeometry, DerivedGeometryCache>();

/**
 * Returns the derived cache slot for a geometry, creating an empty one on first access.
 *
 * @param geometry - Camera geometry.
 * @returns The mutable derived cache record for this geometry.
 */
function derivedFor(geometry: CameraGeometry): DerivedGeometryCache {
  let cached = derivedByGeometry.get(geometry);
  if (cached === undefined) {
    cached = {
      projection: undefined,
      viewRotation: undefined,
      eyeRelativeVP: undefined,
      frustumPlanes: undefined,
    };
    derivedByGeometry.set(geometry, cached);
  }
  return cached;
}

/**
 * Builds the camera geometry for a state and viewport. Results are cached by the scalar state and viewport values so
 * multiple layers querying the same frame pose share one geometry and its derived matrices.
 *
 * @param state - Camera state. A pitch outside `0..60` is clamped.
 * @param viewport - Drawing surface size in pixels.
 * @returns The geometry: eye, basis, distance, near plane and scales.
 * @throws {RangeError} When the viewport or the state is not finite or not positive.
 */
export function computeCameraGeometry(state: CameraState, viewport: ViewportSize): CameraGeometry {
  const { centerX, centerY, zoom, bearingDeg, pitchDeg: rawPitchDeg } = state;
  const { widthPx, heightPx } = viewport;

  for (let i = 0; i < geometryCache.length; i++) {
    const entry = geometryCache[i] as GeometryCacheEntry;
    if (
      entry.centerX === centerX &&
      entry.centerY === centerY &&
      entry.zoom === zoom &&
      entry.bearingDeg === bearingDeg &&
      entry.pitchDeg === rawPitchDeg &&
      entry.widthPx === widthPx &&
      entry.heightPx === heightPx
    ) {
      return entry.geometry;
    }
  }

  assertViewport(viewport);
  const pitchDeg = Math.min(MAX_PITCH_DEG, Math.max(0, rawPitchDeg));
  const bearing = (bearingDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const tilt = tiltFactorFromPitch(pitchDeg);

  // Horizontal screen-up (top of screen) and screen-right, in the world XY plane.
  const top = vec3(Math.sin(bearing), -Math.cos(bearing), 0);
  const right = vec3(Math.cos(bearing), Math.sin(bearing), 0);
  const up = vec3Add(vec3Scale(top, Math.cos(pitch)), vec3(0, 0, Math.sin(pitch)));
  const back = vec3Add(vec3Scale(top, -Math.sin(pitch)), vec3(0, 0, Math.cos(pitch)));

  const target = vec3(centerX, centerY, 0);
  const distanceYards = cameraDistanceYards(zoom, heightPx, tilt);
  const eye = vec3Add(target, vec3Scale(back, distanceYards));
  const tanHalfFov = tanHalfFovForTilt(tilt);
  const stableViewport: ViewportSize = { widthPx, heightPx };

  const geometry: CameraGeometry = {
    eye,
    target,
    right,
    up,
    back,
    viewport: stableViewport,
    tilt,
    tanHalfFov,
    fovYRad: 2 * Math.atan(tanHalfFov),
    focalPx: focalLengthPx(heightPx, tilt),
    distanceYards,
    nearYards: nearPlaneYards(distanceYards),
    pixelsPerYard: pixelsPerYardForZoom(zoom),
  };

  const entry: GeometryCacheEntry = {
    centerX,
    centerY,
    zoom,
    bearingDeg,
    pitchDeg: rawPitchDeg,
    widthPx,
    heightPx,
    geometry,
  };
  if (geometryCache.length < GEOMETRY_CACHE_CAPACITY) {
    geometryCache.push(entry);
  } else {
    geometryCache[geometryCacheNext] = entry;
    geometryCacheNext = (geometryCacheNext + 1) % GEOMETRY_CACHE_CAPACITY;
  }
  return geometry;
}

/**
 * Returns the rotation part of the view matrix. It maps eye-relative offsets to view coordinates. Its translation is
 * zero because the eye is subtracted in float64 before the matrix is applied.
 *
 * @param geometry - Camera geometry.
 * @returns A column-major 4 x 4 matrix.
 */
export function viewRotation(geometry: CameraGeometry): Float64Array {
  const derived = derivedFor(geometry);
  if (derived.viewRotation === undefined) {
    derived.viewRotation = mat4FromBasisRows(geometry.right, geometry.up, geometry.back);
  }
  return derived.viewRotation;
}

/**
 * Returns the reversed-Z projection of the camera.
 *
 * @param geometry - Camera geometry.
 * @returns A column-major 4 x 4 projection matrix, depth in `[0, 1]`.
 */
export function projectionMatrix(geometry: CameraGeometry): Float64Array {
  const derived = derivedFor(geometry);
  if (derived.projection === undefined) {
    derived.projection = mat4ReversedZPerspective(
      geometry.fovYRad,
      geometry.viewport.widthPx / geometry.viewport.heightPx,
      geometry.nearYards,
    );
  }
  return derived.projection;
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
  const base = eyeRelativeViewProjection(geometry);
  const proj = projectionMatrix(geometry);
  const dx = origin.x - geometry.eye.x;
  const dy = origin.y - geometry.eye.y;
  const dz = origin.z - geometry.eye.z;
  const tx = geometry.right.x * dx + geometry.right.y * dy + geometry.right.z * dz;
  const ty = geometry.up.x * dx + geometry.up.y * dy + geometry.up.z * dz;
  const tz = geometry.back.x * dx + geometry.back.y * dy + geometry.back.z * dz;

  const out = new Float64Array(16);
  for (let i = 0; i < 12; i++) {
    out[i] = base[i] as number;
  }
  // Column 3 matches `mat4Multiply(proj, view)` left-to-right accumulation bit-for-bit.
  out[12] = (proj[0] as number) * tx + (proj[4] as number) * ty + (proj[8] as number) * tz + (proj[12] as number);
  out[13] = (proj[1] as number) * tx + (proj[5] as number) * ty + (proj[9] as number) * tz + (proj[13] as number);
  out[14] = (proj[2] as number) * tx + (proj[6] as number) * ty + (proj[10] as number) * tz + (proj[14] as number);
  out[15] = (proj[3] as number) * tx + (proj[7] as number) * ty + (proj[11] as number) * tz + (proj[15] as number);
  return out;
}

/**
 * Returns the view-projection matrix relative to the eye: apply it to `position - eye`, computed in float64.
 *
 * @param geometry - Camera geometry.
 * @returns A column-major 4 x 4 matrix in float64.
 */
export function eyeRelativeViewProjection(geometry: CameraGeometry): Float64Array {
  const derived = derivedFor(geometry);
  if (derived.eyeRelativeVP === undefined) {
    derived.eyeRelativeVP = mat4Multiply(projectionMatrix(geometry), viewRotation(geometry));
  }
  return derived.eyeRelativeVP;
}

/**
 * Returns the six frustum planes of the view in world coordinates, for the tile selector.
 *
 * @param geometry - Camera geometry.
 * @returns 24 floats: `(nx, ny, nz, d)` for left, right, bottom, top, near and far. A point `p` is inside a plane when
 * `nx*x + ny*y + nz*z + d >= 0`.
 */
export function worldFrustumPlanes(geometry: CameraGeometry): Float64Array {
  const derived = derivedFor(geometry);
  if (derived.frustumPlanes === undefined) {
    derived.frustumPlanes = extractFrustumPlanes(eyeRelativeViewProjection(geometry), geometry.eye);
  }
  return derived.frustumPlanes;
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

/**
 * Unprojects a pixel and its reversed-Z depth to a world point, through the inverse of
 * {@link eyeRelativeViewProjection} in float64.
 *
 * @param geometry - Camera geometry.
 * @param pixelX - Horizontal pixel position, `0` at the left edge.
 * @param pixelY - Vertical pixel position, `0` at the top edge.
 * @param depth - Reversed-Z depth in `(0, 1]`; `0` is the cleared background.
 * @returns The point in world yards (`z` is the displayed height), or `null` when the depth is outside `(0, 1]`, an
 * input is not finite, or the matrix is singular.
 */
export function screenDepthToWorld(
  geometry: CameraGeometry,
  pixelX: number,
  pixelY: number,
  depth: number,
): Vec3 | null {
  const isFiniteInput = Number.isFinite(pixelX) && Number.isFinite(pixelY) && Number.isFinite(depth);
  if (!isFiniteInput || !(depth > 0) || depth > 1) {
    return null;
  }
  const inverse = mat4Invert(eyeRelativeViewProjection(geometry));
  if (inverse === null) {
    return null;
  }
  const ndcX = (2 * pixelX) / geometry.viewport.widthPx - 1;
  const ndcY = 1 - (2 * pixelY) / geometry.viewport.heightPx;
  const clip = mat4TransformPoint(inverse, vec3(ndcX, ndcY, depth));
  if (!Number.isFinite(clip.w) || clip.w === 0) {
    return null;
  }
  const point = vec3Add(geometry.eye, vec3(clip.x / clip.w, clip.y / clip.w, clip.z / clip.w));
  const isFinitePoint = Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z);
  return isFinitePoint ? point : null;
}
