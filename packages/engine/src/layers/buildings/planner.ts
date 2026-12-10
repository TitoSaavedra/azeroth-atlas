/**
 * Pure buildings planner: LOD tier selection, frustum culling with tilt-scaled height bounds,
 * nearest-first sorting, mesh VRAM residency, texture-array slot LRU, and triangle winding helpers.
 *
 * This module is pure: no WebGPU, DOM, `self`, `navigator`, or `performance` globals.
 */

import { extractFrustumPlanes } from "../../camera/frustum.js";
import { tiltFactorFromPitch } from "../../camera/projection.js";
import type { ViewportSize } from "../../camera/state.js";
import { computeCameraGeometry, eyeRelativeViewProjection } from "../../camera/view.js";
import type { CameraState } from "../../core/camera.js";
import type { BuildingChunkEntry, BuildingsIndex, BuildingTileEntry } from "../../formats/index-json.js";
import { VramLru } from "../../resources/vram-lru.js";
import { CELL_SIZE_YARDS } from "../../tiles/world-grid.js";

/**
 * Vertical exaggeration matching `TERRAIN_EXAGGERATION` (`layers/terrain/planner.ts` and `crates/bakers`).
 */
export const BUILDING_TERRAIN_EXAGGERATION = 0.55;

/** Zoom threshold below which detailed building draws are skipped (`silhouette` tier). */
export const BUILDINGS_SILHOUETTE_MAX_ZOOM = 5.5;

/** Zoom threshold below which 4x4 chunks (or distance-capped cells) are used (`chunk` tier). */
export const BUILDINGS_CHUNK_MAX_ZOOM = 7.5;

/** Pitch threshold in degrees at or below which the view is treated as flat 2D. */
export const BUILDINGS_FLAT_PITCH_EPSILON_DEG = 0.01;

/** Maximum per-ADT cells selected in `chunk` tier when `index.chunks` is unavailable. */
export const MAX_MID_ZOOM_FALLBACK_CELLS = 64;

/** Seconds before a failed mesh or texture fetch may be retried (base backoff for attempt 1). */
export const BUILDINGS_RETRY_SECONDS = 5;

/** Maximum failed fetch attempts before a building mesh or texture is marked terminally missing for the session. */
export const BUILDINGS_MAX_RETRY_ATTEMPTS = 3;

/**
 * Computes the exponential backoff delay in seconds before retrying a failed building mesh or texture fetch.
 *
 * @param attempt - 1-based failure count (`1 -> 5s`, `2 -> 15s`, `3 -> 45s`).
 * @returns Delay in seconds.
 * @throws {RangeError} When `attempt` is not finite.
 */
export function buildingRetryDelaySeconds(attempt: number): number {
  if (!Number.isFinite(attempt)) {
    throw new RangeError(`attempt must be finite, got ${attempt}`);
  }
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  return BUILDINGS_RETRY_SECONDS * 3 ** exponent;
}

/** Default sun azimuth in degrees (clockwise from north), matching the terrain layer. */
export const BUILDINGS_SUN_AZIMUTH_DEG = 315;

/** Default sun elevation in degrees above the horizon, matching the terrain layer. */
export const BUILDINGS_SUN_ELEVATION_DEG = 45;

/** Default raw elevation bounds in yards before tilt and vertical exaggeration scaling. */
export interface BuildingHeightBounds {
  /** Minimum height in yards. */
  readonly min: number;
  /** Maximum height in yards. */
  readonly max: number;
}

/** Realistic default raw height bounds for buildings in yards. */
export const DEFAULT_BUILDING_HEIGHT_RANGE_YARDS: BuildingHeightBounds = {
  min: -500,
  max: 1500,
};

/** Building LOD tier chosen from the camera zoom. */
export type BuildingLodTier = "silhouette" | "chunk" | "detail";

/** One selected building mesh entry (either a per-ADT cell or a 4x4 chunk) to load or draw. */
export interface PlannedBuildingMesh {
  /** Unique residency key (`tile:{wx}_{wy}` or `chunk:{cx}_{cy}`). */
  readonly key: string;
  /** File path relative to `/tiles/3d/` (e.g. `32_48.wmb`). */
  readonly file: string;
  /** World X origin of this tile/chunk in yards (float64). */
  readonly originX: number;
  /** World Y origin of this tile/chunk in yards (float64). */
  readonly originY: number;
  /** Minimum world X in yards. */
  readonly minX: number;
  /** Minimum world Y in yards. */
  readonly minY: number;
  /** Maximum world X in yards. */
  readonly maxX: number;
  /** Maximum world Y in yards. */
  readonly maxY: number;
  /** Squared horizontal distance from the camera centre to the tile/chunk centre (lower = higher priority). */
  readonly distanceSq: number;
  /** True when this entry represents a 4x4 chunk. */
  readonly isChunk: boolean;
}

/** Result of planning visible building meshes for one frame. */
export interface BuildingPlan {
  /** Active LOD tier for this frame. */
  readonly tier: BuildingLodTier;
  /** Visible meshes ordered nearest-first. Empty in `silhouette` tier. */
  readonly visible: readonly PlannedBuildingMesh[];
}

/**
 * Selects the building LOD tier for a continuous camera zoom level.
 *
 * @param zoom - Continuous camera zoom.
 * @returns `"silhouette"` below `5.5`, `"chunk"` in `[5.5, 7.5)`, `"detail"` at or above `7.5`.
 */
export function selectBuildingLodTier(zoom: number): BuildingLodTier {
  if (zoom < BUILDINGS_SILHOUETTE_MAX_ZOOM) {
    return "silhouette";
  }
  if (zoom < BUILDINGS_CHUNK_MAX_ZOOM) {
    return "chunk";
  }
  return "detail";
}

/**
 * Scales raw building height bounds by the active camera tilt and vertical exaggeration.
 * Returns `[0, 0]` in flat 2D (`pitchDeg <= 0.01`).
 *
 * @param raw - Raw height bounds in yards.
 * @param pitchDeg - Camera pitch in degrees.
 * @returns Effective scaled height bounds in yards.
 * @throws {RangeError} When `pitchDeg` is not finite.
 */
export function effectiveBuildingHeightRange(raw: BuildingHeightBounds, pitchDeg: number): BuildingHeightBounds {
  if (!Number.isFinite(pitchDeg)) {
    throw new RangeError(`pitchDeg must be finite, got ${pitchDeg}`);
  }
  if (pitchDeg <= BUILDINGS_FLAT_PITCH_EPSILON_DEG) {
    return { min: 0, max: 0 };
  }
  const scale = tiltFactorFromPitch(pitchDeg) * BUILDING_TERRAIN_EXAGGERATION;
  return {
    min: raw.min * scale,
    max: raw.max * scale,
  };
}

/**
 * Computes the unit vector from the ground toward the sun, matching the terrain layer.
 *
 * @param azimuthDeg - Sun azimuth in degrees, clockwise from north (`-y`).
 * @param elevationDeg - Sun elevation in degrees above the horizon (`0..90`).
 * @returns Unit sun direction `[x, y, z]` with `z` up.
 * @throws {RangeError} When either angle is not finite.
 */
export function buildingSunDirection(
  azimuthDeg = BUILDINGS_SUN_AZIMUTH_DEG,
  elevationDeg = BUILDINGS_SUN_ELEVATION_DEG,
): readonly [number, number, number] {
  if (!Number.isFinite(azimuthDeg) || !Number.isFinite(elevationDeg)) {
    throw new RangeError("sun angles must be finite");
  }
  const azimuth = (azimuthDeg * Math.PI) / 180;
  const elevation = (elevationDeg * Math.PI) / 180;
  const horizontal = Math.cos(elevation);
  return [Math.sin(azimuth) * horizontal, -Math.cos(azimuth) * horizontal, Math.sin(elevation)];
}

/**
 * Tests whether an axis-aligned world-space bounding box intersects the 6-plane camera frustum.
 *
 * @param planes - 24 floats (`6` planes of `(nx, ny, nz, d)` from {@link extractFrustumPlanes}).
 * @param minX - Minimum world X in yards.
 * @param minY - Minimum world Y in yards.
 * @param minZ - Minimum world Z in yards.
 * @param maxX - Maximum world X in yards.
 * @param maxY - Maximum world Y in yards.
 * @param maxZ - Maximum world Z in yards.
 * @returns `true` when the box is at least partially inside the frustum.
 */
export function isAabbInFrustum(
  planes: Float64Array,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): boolean {
  for (let i = 0; i < 24; i += 4) {
    const nx = planes[i] ?? 0;
    const ny = planes[i + 1] ?? 0;
    const nz = planes[i + 2] ?? 0;
    const d = planes[i + 3] ?? 0;
    const px = nx >= 0 ? maxX : minX;
    const py = ny >= 0 ? maxY : minY;
    const pz = nz >= 0 ? maxZ : minZ;
    if (nx * px + ny * py + nz * pz + d < 0) {
      return false;
    }
  }
  return true;
}

/**
 * Converts a per-ADT tile entry into a {@link PlannedBuildingMesh} if inside the frustum.
 *
 * @param tile - Building tile entry from `index.json`.
 * @param planes - Camera frustum planes.
 * @param heightRange - Tilt-scaled height bounds.
 * @param centerX - Camera centre X in yards.
 * @param centerY - Camera centre Y in yards.
 * @returns The planned mesh, or `null` when culled.
 */
function planTileEntry(
  tile: BuildingTileEntry,
  planes: Float64Array,
  heightRange: BuildingHeightBounds,
  centerX: number,
  centerY: number,
): PlannedBuildingMesh | null {
  const minX = tile.wx * CELL_SIZE_YARDS;
  const minY = tile.wy * CELL_SIZE_YARDS;
  const maxX = minX + CELL_SIZE_YARDS;
  const maxY = minY + CELL_SIZE_YARDS;
  if (!isAabbInFrustum(planes, minX, minY, heightRange.min, maxX, maxY, heightRange.max)) {
    return null;
  }
  const dx = (minX + maxX) * 0.5 - centerX;
  const dy = (minY + maxY) * 0.5 - centerY;
  return {
    key: `tile:${String(tile.wx)}_${String(tile.wy)}`,
    file: tile.file,
    originX: minX,
    originY: minY,
    minX,
    minY,
    maxX,
    maxY,
    distanceSq: dx * dx + dy * dy,
    isChunk: false,
  };
}

/**
 * Converts a 4x4 chunk entry into a {@link PlannedBuildingMesh} if inside the frustum.
 *
 * @param chunk - Building chunk entry from `index.json`.
 * @param planes - Camera frustum planes.
 * @param heightRange - Tilt-scaled height bounds.
 * @param centerX - Camera centre X in yards.
 * @param centerY - Camera centre Y in yards.
 * @returns The planned mesh, or `null` when culled.
 */
function planChunkEntry(
  chunk: BuildingChunkEntry,
  planes: Float64Array,
  heightRange: BuildingHeightBounds,
  centerX: number,
  centerY: number,
): PlannedBuildingMesh | null {
  const minX = chunk.wxMin * CELL_SIZE_YARDS;
  const minY = chunk.wyMin * CELL_SIZE_YARDS;
  const maxX = (chunk.wxMax + 1) * CELL_SIZE_YARDS;
  const maxY = (chunk.wyMax + 1) * CELL_SIZE_YARDS;
  if (!isAabbInFrustum(planes, minX, minY, heightRange.min, maxX, maxY, heightRange.max)) {
    return null;
  }
  const dx = (minX + maxX) * 0.5 - centerX;
  const dy = (minY + maxY) * 0.5 - centerY;
  return {
    key: `chunk:${String(chunk.cx)}_${String(chunk.cy)}`,
    file: chunk.file,
    originX: minX,
    originY: minY,
    minX,
    minY,
    maxX,
    maxY,
    distanceSq: dx * dx + dy * dy,
    isChunk: true,
  };
}

/**
 * Plans the visible building meshes for one frame based on camera state, viewport, and `index.json`.
 *
 * @param index - Validated buildings index.
 * @param camera - Current camera pose.
 * @param viewport - Canvas viewport dimensions in pixels.
 * @param rawHeightRange - Raw height bounds in yards before tilt/exaggeration scaling.
 * @param maxMidZoomFallbackCells - Cap on per-ADT cells used in `chunk` tier when `index.chunks` is absent.
 * @returns Selected LOD tier and nearest-first visible meshes.
 */
export function planBuildingMeshes(
  index: BuildingsIndex,
  camera: CameraState,
  viewport: ViewportSize,
  rawHeightRange: BuildingHeightBounds = DEFAULT_BUILDING_HEIGHT_RANGE_YARDS,
  maxMidZoomFallbackCells = MAX_MID_ZOOM_FALLBACK_CELLS,
): BuildingPlan {
  const tier = selectBuildingLodTier(camera.zoom);
  if (tier === "silhouette") {
    return { tier, visible: [] };
  }

  const geometry = computeCameraGeometry(camera, viewport);
  const vp = eyeRelativeViewProjection(geometry);
  const planes = extractFrustumPlanes(vp, geometry.eye);
  const heightRange = effectiveBuildingHeightRange(rawHeightRange, camera.pitchDeg);

  const visible: PlannedBuildingMesh[] = [];
  const chunks = index.chunks;
  if (tier === "chunk" && chunks !== undefined && chunks.length > 0) {
    for (const chunk of chunks) {
      const entry = planChunkEntry(chunk, planes, heightRange, camera.centerX, camera.centerY);
      if (entry !== null) {
        visible.push(entry);
      }
    }
    visible.sort((a, b) => a.distanceSq - b.distanceSq);
    return { tier, visible };
  }

  for (const tile of index.tiles) {
    const entry = planTileEntry(tile, planes, heightRange, camera.centerX, camera.centerY);
    if (entry !== null) {
      visible.push(entry);
    }
  }
  visible.sort((a, b) => a.distanceSq - b.distanceSq);

  if (tier === "chunk" && visible.length > maxMidZoomFallbackCells) {
    return { tier, visible: visible.slice(0, maxMidZoomFallbackCells) };
  }
  return { tier, visible };
}

/**
 * Computes the unnormalised geometric normal `(b - a) x (c - a)` of a triangle in world space (`x` east, `y` south,
 * `z` up) and checks whether it points in the same hemisphere as a reference outward normal.
 *
 * Because the camera's left-handed `(east, south, up)` basis reflects Y relative to screen up, counter-clockwise
 * screen winding corresponds to `(b - a) x (c - a)` having positive dot product with an outward surface normal when
 * viewed from outside.
 *
 * @param ax - Vertex A X.
 * @param ay - Vertex A Y.
 * @param az - Vertex A Z.
 * @param bx - Vertex B X.
 * @param by - Vertex B Y.
 * @param bz - Vertex B Z.
 * @param cx - Vertex C X.
 * @param cy - Vertex C Y.
 * @param cz - Vertex C Z.
 * @returns Cross product `[nx, ny, nz]`.
 */
export function computeTriangleCross(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): readonly [number, number, number] {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  return [aby * acz - abz * acy, abz * acx - abx * acz, abx * acy - aby * acx];
}

/** Lifecycle state of one building texture slot. */
export type BuildingTextureState = "queued" | "uploading" | "ready" | "failed" | "missing";

/** Mutable slot reference shared between the texture residency table and its LRU. */
export interface BuildingTextureSlotRef {
  /** Array layer index, or `-1` while no slot is reserved. */
  index: number;
}

/** Residency record for one building texture FileDataID. */
export interface BuildingTextureRecord {
  /** Texture FileDataID. */
  readonly fdid: number;
  /** Current residency state. */
  state: BuildingTextureState;
  /** Reserved texture-array slot reference. */
  readonly slot: BuildingTextureSlotRef;
  /** Engine time in seconds after which a failed fetch may retry. */
  retryAtSeconds: number;
  /** Whether a WebP fallback attempt has already been tried after KTX2 failed or returned 204. */
  triedWebpFallback: boolean;
  /** Number of failed fetch attempts recorded for this texture in the current session. */
  attempts: number;
}

/**
 * Pure residency and LRU table for the building texture array (`building-texture` VRAM class).
 */
export class BuildingTextureResidency {
  /** Total array layers in the building texture pool. */
  readonly slotCount: number;
  /** Records by FileDataID. */
  private readonly records = new Map<number, BuildingTextureRecord>();
  /** LRU over allocated slots. */
  private readonly lru: VramLru<number, BuildingTextureSlotRef>;
  /** Free array layer indices. */
  private readonly freeSlots: number[];
  /** Byte size of one texture-array slot. */
  private readonly slotBytes: number;
  /** Texture FileDataIDs whose slots were touched or reserved during the current frame. */
  private readonly touchedKeys = new Set<number>();
  /** Persisted failure attempt counts per FileDataID across failure cooldown expirations. */
  private readonly failureAttempts = new Map<number, number>();

  /**
   * Creates an empty texture residency table.
   *
   * @param slotCount - Total array layers in the building texture pool.
   * @param slotBytes - VRAM bytes per array layer.
   * @throws {RangeError} When `slotCount` or `slotBytes` is not positive.
   */
  constructor(slotCount: number, slotBytes: number) {
    if (!Number.isInteger(slotCount) || slotCount < 1) {
      throw new RangeError(`slotCount must be a positive integer, got ${slotCount}`);
    }
    if (!Number.isFinite(slotBytes) || slotBytes <= 0) {
      throw new RangeError(`slotBytes must be positive, got ${slotBytes}`);
    }
    this.slotCount = slotCount;
    this.slotBytes = slotBytes;
    this.lru = new VramLru<number, BuildingTextureSlotRef>(slotCount * slotBytes);
    this.freeSlots = [];
    for (let i = slotCount - 1; i >= 0; i -= 1) {
      this.freeSlots.push(i);
    }
  }

  /**
   * Advances the LRU frame counter so previously touched textures become evictable.
   */
  beginFrame(): void {
    this.lru.beginFrame();
    this.touchedKeys.clear();
  }

  /**
   * Returns the record for a texture FileDataID, if any.
   *
   * @param fdid - Texture FileDataID.
   * @returns The record, or `undefined`.
   */
  record(fdid: number): BuildingTextureRecord | undefined {
    return this.records.get(fdid);
  }

  /**
   * Yields every FileDataID currently in the `"uploading"` state.
   *
   * @returns Iterable of uploading texture FileDataIDs.
   */
  *uploadingFdids(): Iterable<number> {
    for (const rec of this.records.values()) {
      if (rec.state === "uploading") {
        yield rec.fdid;
      }
    }
  }

  /**
   * Tells whether another texture slot can be reserved in the current frame, either from the free list
   * or by evicting a slot that has not been touched this frame.
   *
   * @returns `true` when a slot is available or evictable this frame.
   */
  canReserveSlot(): boolean {
    return this.freeSlots.length > 0 || this.touchedKeys.size < this.slotCount;
  }

  /**
   * Marks a ready texture as used in the current frame so it is not evicted this frame.
   *
   * @param fdid - Texture FileDataID.
   * @returns Array layer index when ready, or `-1` when not ready.
   */
  touchReadyLayer(fdid: number): number {
    const rec = this.records.get(fdid);
    if (rec === undefined || rec.state !== "ready" || rec.slot.index < 0) {
      return -1;
    }
    this.lru.touch(fdid);
    this.touchedKeys.add(fdid);
    return rec.slot.index;
  }

  /**
   * Marks a visible `"ready"` or `"uploading"` texture as used in the current frame so its slot is protected
   * from eviction while drawn or waiting in the upload queue.
   *
   * @param fdid - Texture FileDataID.
   * @returns Array layer index when `"ready"`, or `-1` otherwise (including `"uploading"`).
   */
  touchVisible(fdid: number): number {
    const rec = this.records.get(fdid);
    if (rec === undefined || rec.slot.index < 0) {
      return -1;
    }
    if (rec.state === "ready") {
      this.lru.touch(fdid);
      this.touchedKeys.add(fdid);
      return rec.slot.index;
    }
    if (rec.state === "uploading") {
      this.lru.touch(fdid);
      this.touchedKeys.add(fdid);
      return -1;
    }
    return -1;
  }

  /**
   * Cancels an `"uploading"` texture record, releasing its slot back to the free pool and deleting the record.
   *
   * @param fdid - Texture FileDataID.
   * @returns `true` when an `"uploading"` record was cancelled; `false` otherwise.
   */
  cancelUploading(fdid: number): boolean {
    const rec = this.records.get(fdid);
    if (rec === undefined || rec.state !== "uploading") {
      return false;
    }
    this.releaseSlot(rec);
    this.records.delete(fdid);
    return true;
  }

  /**
   * Creates a queued record for a texture FileDataID, preserving any prior failure attempt count.
   *
   * @param fdid - Texture FileDataID.
   * @param triedWebpFallback - Whether this request is already a WebP fallback.
   * @returns The created record.
   */
  markQueued(fdid: number, triedWebpFallback = false): BuildingTextureRecord {
    const rec: BuildingTextureRecord = {
      fdid,
      state: "queued",
      slot: { index: -1 },
      retryAtSeconds: 0,
      triedWebpFallback,
      attempts: this.failureAttempts.get(fdid) ?? 0,
    };
    this.records.set(fdid, rec);
    return rec;
  }

  /**
   * Reserves an array slot for a decoded texture, evicting the least-recently-used untouched slot if full.
   *
   * @param rec - Record transitioning from `queued` to `uploading`.
   * @param onEvict - Optional callback invoked for each evicted record after its slot is freed.
   * @returns `true` when a slot was reserved; `false` when all slots are pinned in the current frame.
   */
  reserveSlot(rec: BuildingTextureRecord, onEvict?: (evicted: BuildingTextureRecord) => void): boolean {
    if (rec.slot.index >= 0) {
      rec.state = "uploading";
      this.lru.touch(rec.fdid);
      this.touchedKeys.add(rec.fdid);
      return true;
    }
    const result = this.lru.reserve(rec.fdid, this.slotBytes, rec.slot);
    if (!result.accepted) {
      return false;
    }
    for (const eviction of result.evicted) {
      const evictedRec = this.records.get(eviction.key);
      if (evictedRec !== undefined) {
        if (evictedRec.slot.index >= 0) {
          this.freeSlots.push(evictedRec.slot.index);
          evictedRec.slot.index = -1;
        }
        this.touchedKeys.delete(eviction.key);
        this.records.delete(eviction.key);
        if (onEvict !== undefined) {
          onEvict(evictedRec);
        }
      }
    }
    const slot = this.freeSlots.pop();
    if (slot === undefined) {
      this.lru.remove(rec.fdid);
      return false;
    }
    rec.slot.index = slot;
    rec.state = "uploading";
    this.touchedKeys.add(rec.fdid);
    return true;
  }

  /**
   * Marks a texture record as ready for sampling and clears its failure attempt counter.
   *
   * @param rec - Record whose GPU write has completed.
   */
  markReady(rec: BuildingTextureRecord): void {
    rec.state = "ready";
    rec.attempts = 0;
    this.failureAttempts.delete(rec.fdid);
  }

  /**
   * Records a failed fetch attempt with exponential backoff, or transitions to `"missing"` once
   * {@link BUILDINGS_MAX_RETRY_ATTEMPTS} failures have occurred in this session.
   *
   * @param rec - Record that failed.
   * @param nowSeconds - Current engine time in seconds.
   */
  markFailed(rec: BuildingTextureRecord, nowSeconds: number): void {
    this.releaseSlot(rec);
    rec.attempts += 1;
    if (rec.attempts >= BUILDINGS_MAX_RETRY_ATTEMPTS) {
      rec.state = "missing";
      rec.retryAtSeconds = Number.POSITIVE_INFINITY;
      this.failureAttempts.delete(rec.fdid);
      return;
    }
    this.failureAttempts.set(rec.fdid, rec.attempts);
    rec.state = "failed";
    rec.retryAtSeconds = nowSeconds + buildingRetryDelaySeconds(rec.attempts);
  }

  /**
   * Marks a texture record as permanently missing (204).
   *
   * @param rec - Record that returned missing.
   */
  markMissing(rec: BuildingTextureRecord): void {
    this.releaseSlot(rec);
    rec.state = "missing";
    this.failureAttempts.delete(rec.fdid);
  }

  /**
   * Removes a record and returns its slot to the free list.
   *
   * @param fdid - Texture FileDataID.
   */
  forget(fdid: number): void {
    const rec = this.records.get(fdid);
    if (rec === undefined) {
      return;
    }
    this.releaseSlot(rec);
    this.records.delete(fdid);
  }

  /**
   * Removes failed records whose retry cooldown has elapsed.
   *
   * @param nowSeconds - Current engine time in seconds.
   */
  expireFailures(nowSeconds: number): void {
    for (const [fdid, rec] of this.records) {
      if (rec.state === "failed" && nowSeconds >= rec.retryAtSeconds) {
        this.records.delete(fdid);
      }
    }
  }

  /**
   * Releases any slot held by a record back to the free pool.
   *
   * @param rec - Target record.
   */
  private releaseSlot(rec: BuildingTextureRecord): void {
    if (rec.slot.index >= 0) {
      this.lru.remove(rec.fdid);
      this.freeSlots.push(rec.slot.index);
      rec.slot.index = -1;
    }
    this.touchedKeys.delete(rec.fdid);
  }
}
