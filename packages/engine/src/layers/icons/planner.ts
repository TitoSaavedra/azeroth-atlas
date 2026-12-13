/**
 * Pure planner for the screen-space icons layer: pin state, sprite UV lookup, 150 ms hover/selection tweens,
 * RTC origin rebasing, and dirty-range instance packing.
 *
 * This module is pure and never references WebGPU or DOM globals.
 */

import { standard } from "../../clock/easing.js";
import type { FrameInfo } from "../../core/layer.js";
import type { IconAtlasIndex, IconSpriteRect } from "../../formats/icon-atlas.js";

/** Duration of hover and selection scale/highlight tweens in milliseconds (design section 4). */
export const HOVER_TWEEN_DURATION_MS = 150;

/** Floats per icon instance (`relPosAndSize`, `uvRect`, `color`, `state`). */
export const ICON_INSTANCE_FLOATS = 16;

/** Bytes per icon instance. */
export const ICON_INSTANCE_BYTES = ICON_INSTANCE_FLOATS * 4;

/** Floats in the icons uniform block (`mat4` + `viewport_time` + `params`). */
export const ICON_UNIFORM_FLOATS = 24;

/** Bytes in the icons uniform block. */
export const ICON_UNIFORM_BYTES = ICON_UNIFORM_FLOATS * 4;

/** Maximum number of simultaneous icon instances in one frame buffer. */
export const MAX_ICON_INSTANCES = 4096;

/** Default screen-space icon size in device pixels. */
export const DEFAULT_ICON_SIZE_PX = 28;

/** Distance in yards before the RTC origin rebases to the camera center. */
const RTC_REBASE_DISTANCE_YARDS = 4096;

/** Fallback procedural atlas size in texels. */
export const FALLBACK_ICON_ATLAS_SIZE = 64;

/** NDC margin around the viewport (`[-1.15, 1.15]`) used for frustum culling before packing. */
const PIN_NDC_CULL_MARGIN = 1.15;

/** One map pin rendered by the icons layer. */
export interface IconPin {
  /** Unique pin identifier used for hover and selection targeting. */
  readonly id: string;
  /** Optional stable numeric feature ID returned by GPU picking. Defaults to 1-based pin index. */
  readonly featureId?: number;
  /** World X coordinate in yards. */
  readonly x: number;
  /** World Y coordinate in yards. */
  readonly y: number;
  /** Optional world Z elevation in yards. Defaults to `0`. */
  readonly z?: number;
  /** Semantic sprite key in the icon atlas (falls back to `"default"`). */
  readonly sprite: string;
  /** Screen-space size in device pixels. Defaults to {@link DEFAULT_ICON_SIZE_PX}. */
  readonly sizePx?: number;
  /** Optional RGBA tint in `[0, 1]`. Defaults to opaque white. */
  readonly color?: readonly [number, number, number, number];
  /** Enables GPU pulse animation when `true` and `reducedMotion` is `false`. */
  readonly pulse?: boolean;
  /** Optional minimum camera zoom at which this pin is visible. */
  readonly minZoom?: number;
}

/** Contiguous dirty range in the instance buffer that must be uploaded via `queue.writeBuffer`. */
export interface IconDirtyRange {
  /** First dirty instance index (inclusive). */
  readonly startInstance: number;
  /** Number of dirty instances. */
  readonly instanceCount: number;
  /** Byte offset in the instance buffer. */
  readonly byteOffset: number;
  /** Byte length to upload. */
  readonly byteLength: number;
}

/** Output of one {@link IconsPlanner.plan} call. */
export interface IconsPlanResult {
  /** Total active instances to draw. */
  readonly instanceCount: number;
  /** Dirty byte range to upload, or `null` when no instance data changed. */
  readonly dirtyRange: IconDirtyRange | null;
  /** `true` while any hover or selection tween is still progressing. */
  readonly activeTweens: boolean;
  /** `true` when at least one pin has `pulse: true`. */
  readonly hasPulsingPins: boolean;
  /** Active RTC origin X in yards. */
  readonly originX: number;
  /** Active RTC origin Y in yards. */
  readonly originY: number;
}

/** Per-pin tween progress state. */
interface PinTweenState {
  /** Linear hover progress in `[0, 1]`. */
  hoverProgress: number;
  /** Linear selection progress in `[0, 1]`. */
  selectedProgress: number;
}

/** Cached camera and viewport snapshot used to skip frustum culling on stationary frames. */
interface IconCameraKey {
  readonly centerX: number;
  readonly centerY: number;
  readonly zoom: number;
  readonly bearingDeg: number;
  readonly pitchDeg: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

/**
 * Returns a valid version 1 {@link IconAtlasIndex} describing the 64x64 procedural fallback atlas.
 *
 * @returns Fallback icon atlas index with a `"default"` sprite.
 */
export function createFallbackIconAtlasIndex(): IconAtlasIndex {
  return {
    version: 1,
    atlas: {
      width: FALLBACK_ICON_ATLAS_SIZE,
      height: FALLBACK_ICON_ATLAS_SIZE,
      file: "procedural-fallback",
    },
    sprites: {
      default: {
        x: 0,
        y: 0,
        w: FALLBACK_ICON_ATLAS_SIZE,
        h: FALLBACK_ICON_ATLAS_SIZE,
        anchorX: 0.5,
        anchorY: 0.5,
      },
    },
  };
}

/**
 * Pure state machine and instance packer for {@link IconPin} rendering.
 */
export class IconsPlanner {
  /** Active icon atlas index used for sprite UV resolution. */
  private atlasIndex: IconAtlasIndex;
  /** Full pin list (zoom-filtered and frustum-culled in `plan` before packing up to {@link MAX_ICON_INSTANCES}). */
  private pins: readonly IconPin[] = [];
  /** Numeric feature ID per pin in `pins` for GPU picking. */
  private allPinFeatureIds: number[] = [];
  /** Indices into `pins` of the currently packed visible instances (`<= MAX_ICON_INSTANCES`). */
  private packedIndices: number[] = [];
  /** Numeric feature ID per packed instance index for GPU picking. */
  private packedFeatureIds: number[] = [];
  /** Reverse mapping from numeric feature ID back to string pin ID. */
  private readonly featureIdToPinId = new Map<number, string>();
  /** Currently hovered pin id, or `null`. */
  private hoveredId: string | null = null;
  /** Currently selected pin id, or `null`. */
  private selectedId: string | null = null;
  /** Per-pin tween state keyed by pin id. */
  private readonly tweens = new Map<string, PinTweenState>();
  /** Current RTC origin X in yards. */
  private originX = 0;
  /** Current RTC origin Y in yards. */
  private originY = 0;
  /** Whether the RTC origin has been initialized. */
  private hasOrigin = false;
  /** Marks the entire active instance range dirty for upload on the next `plan` call. */
  private fullDirty = true;
  /** Last camera/viewport snapshot used for frustum culling. */
  private lastCameraKey: IconCameraKey | undefined;

  /**
   * Creates an icons planner initialized with the procedural fallback atlas index.
   *
   * @param initialIndex - Optional initial icon atlas index.
   */
  constructor(initialIndex: IconAtlasIndex = createFallbackIconAtlasIndex()) {
    this.atlasIndex = initialIndex;
  }

  /**
   * Updates the icon atlas index used to resolve sprite UV rectangles and marks all instances dirty.
   *
   * @param index - Validated icon atlas index.
   */
  setAtlasIndex(index: IconAtlasIndex): void {
    this.atlasIndex = index;
    this.fullDirty = true;
  }

  /**
   * Replaces the active pin list, preserving tween progress for pin ids that remain present.
   *
   * @param pins - New pin array (zoom-filtered and viewport-culled during {@link plan}).
   */
  setPins(pins: readonly IconPin[]): void {
    const copied = [...pins];
    const nextTweens = new Map<string, PinTweenState>();
    for (const pin of copied) {
      const prev = this.tweens.get(pin.id);
      if (prev !== undefined) {
        nextTweens.set(pin.id, prev);
      } else {
        nextTweens.set(pin.id, {
          hoverProgress: pin.id === this.hoveredId ? 1 : 0,
          selectedProgress: pin.id === this.selectedId ? 1 : 0,
        });
      }
    }
    this.tweens.clear();
    for (const [id, state] of nextTweens) {
      this.tweens.set(id, state);
    }
    this.pins = copied;
    this.allPinFeatureIds = [];
    this.packedIndices = [];
    this.packedFeatureIds = [];
    this.featureIdToPinId.clear();
    for (let i = 0; i < copied.length; i += 1) {
      const pin = copied[i];
      if (pin === undefined) {
        continue;
      }
      const fid =
        pin.featureId !== undefined && Number.isInteger(pin.featureId) && pin.featureId >= 0 ? pin.featureId : i + 1;
      this.allPinFeatureIds.push(fid);
      this.featureIdToPinId.set(fid, pin.id);
    }
    this.fullDirty = true;
    this.lastCameraKey = undefined;
  }

  /**
   * Returns the numeric picking feature ID for the packed instance at `index`.
   *
   * @param index - Zero-based packed instance index.
   * @returns Numeric feature ID (`>= 0`), or `index + 1` if out of range.
   */
  getFeatureId(index: number): number {
    return this.packedFeatureIds[index] ?? index + 1;
  }

  /**
   * Resolves a numeric picking `featureId` back to the owning pin's string ID.
   *
   * @param featureId - Feature ID returned by `PickResult`.
   * @returns Pin string ID, or `null` when unknown.
   */
  pinIdForFeature(featureId: number): string | null {
    return this.featureIdToPinId.get(featureId) ?? null;
  }

  /**
   * Sets the hovered pin id (`null` clears hover).
   *
   * @param id - Pin id or `null`.
   */
  setHoveredPin(id: string | null): void {
    this.hoveredId = id;
  }

  /**
   * Sets the selected pin id (`null` clears selection).
   *
   * @param id - Pin id or `null`.
   */
  setSelectedPin(id: string | null): void {
    this.selectedId = id;
  }

  /**
   * Returns the current pin count.
   *
   * @returns Number of active pins.
   */
  get pinCount(): number {
    return this.pins.length;
  }

  /**
   * Advances hover/selection tweens, packs dirty instances into `outInstances`, and fills `outUniform`.
   *
   * @param frame - Current frame info.
   * @param outInstances - Reusable instance scratch buffer (`>= MAX_ICON_INSTANCES * ICON_INSTANCE_FLOATS`).
   * @param outUniform - Reusable uniform scratch buffer (`>= ICON_UNIFORM_FLOATS`).
   * @returns Plan summary including the minimal dirty byte range to upload.
   * @throws {RangeError} When `outInstances` or `outUniform` is too small.
   */
  plan(frame: FrameInfo, outInstances: Float32Array, outUniform: Float32Array): IconsPlanResult {
    if (outUniform.length < ICON_UNIFORM_FLOATS) {
      throw new RangeError(
        `outUniform length ${String(outUniform.length)} must be at least ${String(ICON_UNIFORM_FLOATS)}`,
      );
    }
    if (this.pins.length > 0 && outInstances.length < ICON_INSTANCE_FLOATS) {
      throw new RangeError(
        `outInstances length ${String(outInstances.length)} must be at least ${String(ICON_INSTANCE_FLOATS)}`,
      );
    }

    const cam = frame.camera.state;
    const { centerX, centerY } = cam;
    if (
      !this.hasOrigin ||
      Math.abs(centerX - this.originX) > RTC_REBASE_DISTANCE_YARDS ||
      Math.abs(centerY - this.originY) > RTC_REBASE_DISTANCE_YARDS
    ) {
      this.originX = centerX;
      this.originY = centerY;
      this.hasOrigin = true;
      this.fullDirty = true;
    }

    const viewProj = frame.camera.relativeMatrix(this.originX, this.originY);
    const camKey: IconCameraKey = {
      centerX,
      centerY,
      zoom: cam.zoom,
      bearingDeg: cam.bearingDeg,
      pitchDeg: cam.pitchDeg,
      viewportWidth: frame.viewportWidth,
      viewportHeight: frame.viewportHeight,
    };

    const needCull = this.fullDirty || this.lastCameraKey === undefined || !cameraKeysEqual(this.lastCameraKey, camKey);
    let forcePackAll = this.fullDirty;

    if (needCull) {
      const m0 = viewProj[0] ?? 0;
      const m1 = viewProj[1] ?? 0;
      const m3 = viewProj[3] ?? 0;
      const m4 = viewProj[4] ?? 0;
      const m5 = viewProj[5] ?? 0;
      const m7 = viewProj[7] ?? 0;
      const m8 = viewProj[8] ?? 0;
      const m9 = viewProj[9] ?? 0;
      const m11 = viewProj[11] ?? 0;
      const m12 = viewProj[12] ?? 0;
      const m13 = viewProj[13] ?? 0;
      const m15 = viewProj[15] ?? 0;

      const nextPackedIndices: number[] = [];
      const nextPackedFeatureIds: number[] = [];

      for (let i = 0; i < this.pins.length; i += 1) {
        const pin = this.pins[i];
        if (pin === undefined) {
          continue;
        }
        if (pin.minZoom !== undefined && cam.zoom < pin.minZoom) {
          continue;
        }
        const rx = pin.x - this.originX;
        const ry = pin.y - this.originY;
        const rz = pin.z ?? 0;
        const clipW = m3 * rx + m7 * ry + m11 * rz + m15;
        if (clipW <= 0) {
          continue;
        }
        const clipX = m0 * rx + m4 * ry + m8 * rz + m12;
        const clipY = m1 * rx + m5 * ry + m9 * rz + m13;
        const ndcX = clipX / clipW;
        const ndcY = clipY / clipW;
        if (
          ndcX < -PIN_NDC_CULL_MARGIN ||
          ndcX > PIN_NDC_CULL_MARGIN ||
          ndcY < -PIN_NDC_CULL_MARGIN ||
          ndcY > PIN_NDC_CULL_MARGIN
        ) {
          continue;
        }
        nextPackedIndices.push(i);
        nextPackedFeatureIds.push(this.allPinFeatureIds[i] ?? i + 1);
        if (nextPackedIndices.length >= MAX_ICON_INSTANCES) {
          break;
        }
      }

      if (!forcePackAll) {
        if (nextPackedIndices.length !== this.packedIndices.length) {
          forcePackAll = true;
        } else {
          for (let k = 0; k < nextPackedIndices.length; k += 1) {
            if (nextPackedIndices[k] !== this.packedIndices[k]) {
              forcePackAll = true;
              break;
            }
          }
        }
      }

      this.packedIndices = nextPackedIndices;
      this.packedFeatureIds = nextPackedFeatureIds;
      this.lastCameraKey = camKey;
    }

    const count = this.packedIndices.length;
    if (outInstances.length < count * ICON_INSTANCE_FLOATS) {
      throw new RangeError(`outInstances length ${String(outInstances.length)} is too small for ${String(count)} pins`);
    }

    const durationSec = HOVER_TWEEN_DURATION_MS / 1000;
    const step = frame.reducedMotion ? 1 : Math.max(0, frame.deltaSeconds) / durationSec;

    let minDirty = forcePackAll && count > 0 ? 0 : count;
    let maxDirty = forcePackAll && count > 0 ? count - 1 : -1;
    let activeTweens = false;
    let hasPulsingPins = false;

    const invW = 1 / this.atlasIndex.atlas.width;
    const invH = 1 / this.atlasIndex.atlas.height;

    for (let slot = 0; slot < count; slot += 1) {
      const pinIndex = this.packedIndices[slot];
      const pin = pinIndex !== undefined ? this.pins[pinIndex] : undefined;
      if (pin === undefined) {
        continue;
      }
      if (pin.pulse === true) {
        hasPulsingPins = true;
      }

      let tween = this.tweens.get(pin.id);
      if (tween === undefined) {
        tween = { hoverProgress: 0, selectedProgress: 0 };
        this.tweens.set(pin.id, tween);
      }

      const hoverTarget = pin.id === this.hoveredId ? 1 : 0;
      const selectedTarget = pin.id === this.selectedId ? 1 : 0;

      const prevHover = tween.hoverProgress;
      const prevSelected = tween.selectedProgress;

      tween.hoverProgress = advanceToward(prevHover, hoverTarget, step, frame.reducedMotion);
      tween.selectedProgress = advanceToward(prevSelected, selectedTarget, step, frame.reducedMotion);

      if (tween.hoverProgress !== hoverTarget || tween.selectedProgress !== selectedTarget) {
        activeTweens = true;
      }

      const pinChanged = forcePackAll || tween.hoverProgress !== prevHover || tween.selectedProgress !== prevSelected;
      if (pinChanged) {
        if (slot < minDirty) {
          minDirty = slot;
        }
        if (slot > maxDirty) {
          maxDirty = slot;
        }
        const rect = this.resolveSprite(pin.sprite);
        const base = slot * ICON_INSTANCE_FLOATS;
        const sizePx =
          pin.sizePx !== undefined && Number.isFinite(pin.sizePx) && pin.sizePx > 0 ? pin.sizePx : DEFAULT_ICON_SIZE_PX;
        const color = pin.color;

        outInstances[base] = pin.x - this.originX;
        outInstances[base + 1] = pin.y - this.originY;
        outInstances[base + 2] = pin.z ?? 0;
        outInstances[base + 3] = sizePx;

        outInstances[base + 4] = rect.x * invW;
        outInstances[base + 5] = rect.y * invH;
        outInstances[base + 6] = (rect.x + rect.w) * invW;
        outInstances[base + 7] = (rect.y + rect.h) * invH;

        outInstances[base + 8] = color ? color[0] : 1;
        outInstances[base + 9] = color ? color[1] : 1;
        outInstances[base + 10] = color ? color[2] : 1;
        outInstances[base + 11] = color ? color[3] : 1;

        outInstances[base + 12] = standard(tween.hoverProgress);
        outInstances[base + 13] = standard(tween.selectedProgress);
        outInstances[base + 14] = pin.pulse === true ? 1 : 0;
        outInstances[base + 15] = rect.anchorY ?? 0.5;
      }
    }

    this.fullDirty = false;

    outUniform.set(viewProj, 0);
    outUniform[16] = Math.max(1, frame.viewportWidth);
    outUniform[17] = Math.max(1, frame.viewportHeight);
    outUniform[18] = frame.timeSeconds;
    outUniform[19] = frame.reducedMotion ? 1 : 0;
    // Hover scale boost, selection scale boost, pulse speed (rad/s), pulse scale amplitude.
    outUniform[20] = 0.18;
    outUniform[21] = 0.25;
    outUniform[22] = 4.0;
    outUniform[23] = 0.12;

    let dirtyRange: IconDirtyRange | null = null;
    if (maxDirty >= minDirty && count > 0) {
      const dirtyCount = maxDirty - minDirty + 1;
      dirtyRange = {
        startInstance: minDirty,
        instanceCount: dirtyCount,
        byteOffset: minDirty * ICON_INSTANCE_BYTES,
        byteLength: dirtyCount * ICON_INSTANCE_BYTES,
      };
    }

    return {
      instanceCount: count,
      dirtyRange,
      activeTweens,
      hasPulsingPins,
      originX: this.originX,
      originY: this.originY,
    };
  }

  /**
   * Looks up a sprite rectangle by name, falling back to `"default"` or the first sprite in the atlas.
   *
   * @param name - Semantic sprite name.
   * @returns Resolved sprite rectangle.
   */
  private resolveSprite(name: string): IconSpriteRect {
    const direct = this.atlasIndex.sprites[name];
    if (direct !== undefined) {
      return direct;
    }
    const fallback = this.atlasIndex.sprites["default"];
    if (fallback !== undefined) {
      return fallback;
    }
    const first = Object.values(this.atlasIndex.sprites)[0];
    if (first !== undefined) {
      return first;
    }
    return {
      x: 0,
      y: 0,
      w: this.atlasIndex.atlas.width,
      h: this.atlasIndex.atlas.height,
      anchorX: 0.5,
      anchorY: 0.5,
    };
  }
}

/**
 * Advances a scalar value toward `target` by `step`, snapping immediately under reduced motion.
 *
 * @param current - Current value in `[0, 1]`.
 * @param target - Target value (`0` or `1`).
 * @param step - Maximum step size for this frame.
 * @param reducedMotion - When `true`, returns `target` immediately.
 * @returns Updated progress in `[0, 1]`.
 */
function advanceToward(current: number, target: number, step: number, reducedMotion: boolean): number {
  if (reducedMotion || current === target) {
    return target;
  }
  if (current < target) {
    return Math.min(target, current + step);
  }
  return Math.max(target, current - step);
}

/**
 * Checks whether two {@link IconCameraKey} snapshots are identical.
 *
 * @param a - Previous camera key.
 * @param b - Current camera key.
 * @returns `true` when every camera and viewport field matches.
 */
function cameraKeysEqual(a: IconCameraKey, b: IconCameraKey): boolean {
  const isEqual =
    a.centerX === b.centerX &&
    a.centerY === b.centerY &&
    a.zoom === b.zoom &&
    a.bearingDeg === b.bearingDeg &&
    a.pitchDeg === b.pitchDeg &&
    a.viewportWidth === b.viewportWidth &&
    a.viewportHeight === b.viewportHeight;
  return isEqual;
}
