/**
 * Pure planner for the MSDF labels layer: UTF-8 glyph shaping, priority-sorted screen-space 2D AABB collision
 * culling, camera/viewport/labels dirty caching, and single-batch glyph instance packing.
 *
 * This module is pure and never references WebGPU or DOM globals.
 */

import type { FrameInfo } from "../../core/layer.js";
import { REQUIRED_CHARSET_ES_EN, type GlyphAtlasMetrics, type GlyphMetric } from "../../formats/glyph-atlas.js";

/** Floats per shaped glyph instance (`rectPx`, `uvRect`, `fillColor`, `haloColor`). */
export const LABEL_INSTANCE_FLOATS = 16;

/** Bytes per shaped glyph instance. */
export const LABEL_INSTANCE_BYTES = LABEL_INSTANCE_FLOATS * 4;

/** Floats in the labels uniform block (`viewport_params` + `extra`). */
export const LABEL_UNIFORM_FLOATS = 8;

/** Bytes in the labels uniform block. */
export const LABEL_UNIFORM_BYTES = LABEL_UNIFORM_FLOATS * 4;

/** Maximum glyph quad instances emitted in one batch. */
export const MAX_LABEL_GLYPHS = 8192;

/** Default screen-space font size in device pixels. */
export const DEFAULT_LABEL_FONT_SIZE_PX = 14;

/** Padding around each label's screen-space AABB for collision culling, in device pixels. */
export const DEFAULT_LABEL_COLLISION_PAD_PX = 4;

/** Procedural fallback MSDF glyph atlas side length in texels. */
export const FALLBACK_GLYPH_ATLAS_SIZE = 64;

/** One map label rendered by the labels layer. */
export interface MapLabel {
  /** Unique label identifier (used for deterministic tie-breaking). */
  readonly id: string;
  /** UTF-8 label text. */
  readonly text: string;
  /** World X coordinate in yards. */
  readonly x: number;
  /** World Y coordinate in yards. */
  readonly y: number;
  /** Optional world Z elevation in yards. Defaults to `0`. */
  readonly z?: number;
  /** Collision priority: higher values are placed first and win overlaps. */
  readonly priority: number;
  /** Screen-space font size in device pixels. Defaults to {@link DEFAULT_LABEL_FONT_SIZE_PX}. */
  readonly fontSizePx?: number;
  /** Text fill RGBA in `[0, 1]`. Defaults to warm white `[0.98, 0.97, 0.94, 1]`. */
  readonly color?: readonly [number, number, number, number];
  /** Text halo RGBA in `[0, 1]`. Defaults to dark charcoal `[0.06, 0.08, 0.12, 0.92]`. */
  readonly haloColor?: readonly [number, number, number, number];
  /** Optional minimum camera zoom at which this label is visible. */
  readonly minZoom?: number;
  /** Optional maximum camera zoom at which this label is visible. */
  readonly maxZoom?: number;
  /** Optional vertical screen offset in device pixels (positive = downward). */
  readonly offsetPxY?: number;
}

/** Axis-aligned 2D rectangle in screen pixel coordinates (top-left origin). */
export interface ScreenBox2D {
  /** Left edge in pixels. */
  readonly minX: number;
  /** Top edge in pixels. */
  readonly minY: number;
  /** Right edge in pixels. */
  readonly maxX: number;
  /** Bottom edge in pixels. */
  readonly maxY: number;
}

/** One positioned glyph in local label pixel coordinates before anchoring. */
export interface ShapedGlyph {
  /** Glyph metric from the active atlas. */
  readonly metric: GlyphMetric;
  /** Local left offset in pixels from the label's left edge. */
  readonly xPx: number;
  /** Local top offset in pixels relative to the baseline (y down). */
  readonly yPx: number;
  /** Quad width in pixels. */
  readonly wPx: number;
  /** Quad height in pixels. */
  readonly hPx: number;
}

/** Shaped UTF-8 label layout in local pixel coordinates. */
export interface ShapedText {
  /** Positioned visible glyphs (spaces are omitted). */
  readonly glyphs: readonly ShapedGlyph[];
  /** Total advance width in pixels. */
  readonly widthPx: number;
  /** Line height in pixels. */
  readonly heightPx: number;
}

/** Output of one {@link LabelsPlanner.plan} call. */
export interface LabelsPlanResult {
  /** Total visible glyph quad instances packed into the instance scratch buffer. */
  readonly glyphCount: number;
  /** Ids of labels that survived zoom, frustum, and collision culling, in priority order. */
  readonly visibleLabelIds: readonly string[];
  /** `true` when layout was recomputed and buffers must be uploaded; `false` on cached stationary frames. */
  readonly changed: boolean;
}

/** Cached camera/viewport/data key used to skip recomputation on stationary frames. */
interface PlanCacheKey {
  readonly centerX: number;
  readonly centerY: number;
  readonly zoom: number;
  readonly bearingDeg: number;
  readonly pitchDeg: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly labelsVersion: number;
  readonly atlasVersion: number;
}

/** Default text fill color. */
const DEFAULT_FILL: readonly [number, number, number, number] = [0.98, 0.97, 0.94, 1.0];

/** Default dark halo color. */
const DEFAULT_HALO: readonly [number, number, number, number] = [0.06, 0.08, 0.12, 0.92];

/**
 * Creates a valid version 1 {@link GlyphAtlasMetrics} describing the 64x64 procedural fallback MSDF atlas covering
 * {@link REQUIRED_CHARSET_ES_EN}.
 *
 * @returns Fallback glyph atlas metrics.
 */
export function createFallbackGlyphAtlasMetrics(): GlyphAtlasMetrics {
  const glyphs: GlyphMetric[] = [];
  for (const ch of REQUIRED_CHARSET_ES_EN) {
    const codepoint = ch.codePointAt(0);
    if (codepoint === undefined) {
      continue;
    }
    if (ch === " ") {
      glyphs.push({ codepoint, char: ch, advance: 0.34 });
    } else {
      glyphs.push({
        codepoint,
        char: ch,
        advance: 0.6,
        planeBounds: { left: 0.04, bottom: -0.1, right: 0.56, top: 0.76 },
        atlasBounds: { left: 4, bottom: 4, right: FALLBACK_GLYPH_ATLAS_SIZE - 4, top: FALLBACK_GLYPH_ATLAS_SIZE - 4 },
      });
    }
  }
  return {
    version: 1,
    fontFamily: "ProceduralFallbackMSDF",
    atlas: {
      width: FALLBACK_GLYPH_ATLAS_SIZE,
      height: FALLBACK_GLYPH_ATLAS_SIZE,
      distanceRange: 4,
      size: 32,
    },
    metrics: {
      lineHeight: 1.2,
      ascender: 0.9,
      descender: -0.24,
    },
    glyphs,
  };
}

/**
 * Tests whether two 2D screen-space AABBs intersect.
 *
 * @param a - First bounding box.
 * @param b - Second bounding box.
 * @returns `true` when the two boxes overlap with positive area.
 */
export function boxesOverlap(a: ScreenBox2D, b: ScreenBox2D): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

/**
 * Shapes a UTF-8 string into local pixel glyph quads using the provided glyph map.
 *
 * @param text - UTF-8 string to shape.
 * @param fontSizePx - Target font size in device pixels.
 * @param lineHeightEm - Font line height in em units.
 * @param glyphMap - Lookup map from Unicode codepoint to {@link GlyphMetric}.
 * @param fallbackGlyph - Optional fallback glyph used when a codepoint is missing.
 * @returns Shaped glyphs and total bounding dimensions in pixels.
 */
export function shapeUtf8Text(
  text: string,
  fontSizePx: number,
  lineHeightEm: number,
  glyphMap: ReadonlyMap<number, GlyphMetric>,
  fallbackGlyph: GlyphMetric | undefined,
): ShapedText {
  const glyphs: ShapedGlyph[] = [];
  let penX = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    const metric = glyphMap.get(cp) ?? fallbackGlyph;
    if (metric === undefined) {
      penX += 0.5 * fontSizePx;
      continue;
    }
    const pb = metric.planeBounds;
    const ab = metric.atlasBounds;
    if (pb !== undefined && ab !== undefined) {
      const xPx = penX + pb.left * fontSizePx;
      // Convert em y-up bounds to screen y-down offsets from baseline.
      const yPx = -pb.top * fontSizePx;
      const wPx = (pb.right - pb.left) * fontSizePx;
      const hPx = (pb.top - pb.bottom) * fontSizePx;
      glyphs.push({ metric, xPx, yPx, wPx, hPx });
    }
    penX += metric.advance * fontSizePx;
  }

  return {
    glyphs,
    widthPx: penX,
    heightPx: lineHeightEm * fontSizePx,
  };
}

/**
 * Pure batch planner and collision culler for map labels.
 */
export class LabelsPlanner {
  /** Active glyph atlas metrics. */
  private atlasMetrics: GlyphAtlasMetrics;
  /** Fast codepoint lookup table built from `atlasMetrics`. */
  private glyphMap = new Map<number, GlyphMetric>();
  /** Fallback glyph (`'?'`) for unknown codepoints. */
  private fallbackGlyph: GlyphMetric | undefined;
  /** Current map labels. */
  private labels: readonly MapLabel[] = [];
  /** Monotonic version incremented on `setLabels`. */
  private labelsVersion = 0;
  /** Monotonic version incremented on `setAtlasMetrics`. */
  private atlasVersion = 0;
  /** Last planned snapshot for stationary-frame cache hits. */
  private lastKey: PlanCacheKey | undefined;
  /** Cached glyph count from the last recomputation. */
  private lastGlyphCount = 0;
  /** Cached visible label ids from the last recomputation. */
  private lastVisibleIds: readonly string[] = [];

  /**
   * Creates a labels planner initialized with the procedural fallback glyph atlas metrics.
   *
   * @param initialMetrics - Optional initial glyph atlas metrics.
   */
  constructor(initialMetrics: GlyphAtlasMetrics = createFallbackGlyphAtlasMetrics()) {
    this.atlasMetrics = initialMetrics;
    this.rebuildGlyphMap();
  }

  /**
   * Updates the active glyph atlas metrics and invalidates the layout cache.
   *
   * @param metrics - Validated glyph atlas metrics.
   */
  setAtlasMetrics(metrics: GlyphAtlasMetrics): void {
    this.atlasMetrics = metrics;
    this.atlasVersion += 1;
    this.rebuildGlyphMap();
  }

  /**
   * Replaces the active label list and invalidates the layout cache.
   *
   * @param labels - Map labels to plan.
   */
  setLabels(labels: readonly MapLabel[]): void {
    this.labels = [...labels];
    this.labelsVersion += 1;
  }

  /**
   * Projects, priority-sorts, collision-culls, and shapes visible labels into `outGlyphs` and `outUniform`.
   * Recomputes only when the camera pose, viewport size, labels, or atlas metrics changed since the last call.
   *
   * @param frame - Current frame info.
   * @param outGlyphs - Pre-allocated glyph instance scratch buffer (`>= MAX_LABEL_GLYPHS * LABEL_INSTANCE_FLOATS`).
   * @param outUniform - Pre-allocated uniform scratch buffer (`>= LABEL_UNIFORM_FLOATS`).
   * @returns Plan summary including whether GPU buffers need uploading.
   * @throws {RangeError} When `outGlyphs` or `outUniform` is too small.
   */
  plan(frame: FrameInfo, outGlyphs: Float32Array, outUniform: Float32Array): LabelsPlanResult {
    if (outUniform.length < LABEL_UNIFORM_FLOATS) {
      throw new RangeError(
        `outUniform length ${String(outUniform.length)} must be at least ${String(LABEL_UNIFORM_FLOATS)}`,
      );
    }
    if (outGlyphs.length < LABEL_INSTANCE_FLOATS) {
      throw new RangeError(`outGlyphs length ${String(outGlyphs.length)} is too small`);
    }

    const cam = frame.camera.state;
    const key: PlanCacheKey = {
      centerX: cam.centerX,
      centerY: cam.centerY,
      zoom: cam.zoom,
      bearingDeg: cam.bearingDeg,
      pitchDeg: cam.pitchDeg,
      viewportWidth: frame.viewportWidth,
      viewportHeight: frame.viewportHeight,
      labelsVersion: this.labelsVersion,
      atlasVersion: this.atlasVersion,
    };

    if (this.lastKey !== undefined && cacheKeysEqual(this.lastKey, key)) {
      return {
        glyphCount: this.lastGlyphCount,
        visibleLabelIds: this.lastVisibleIds,
        changed: false,
      };
    }

    const vp = frame.camera.relativeMatrix(cam.centerX, cam.centerY);
    const vw = Math.max(1, frame.viewportWidth);
    const vh = Math.max(1, frame.viewportHeight);
    const m0 = vp[0] ?? 0;
    const m1 = vp[1] ?? 0;
    const m3 = vp[3] ?? 0;
    const m4 = vp[4] ?? 0;
    const m5 = vp[5] ?? 0;
    const m7 = vp[7] ?? 0;
    const m8 = vp[8] ?? 0;
    const m9 = vp[9] ?? 0;
    const m11 = vp[11] ?? 0;
    const m12 = vp[12] ?? 0;
    const m13 = vp[13] ?? 0;
    const m15 = vp[15] ?? 0;

    interface Candidate {
      readonly label: MapLabel;
      readonly screenX: number;
      readonly screenY: number;
    }

    const candidates: Candidate[] = [];
    for (const label of this.labels) {
      if (label.text.length === 0) {
        continue;
      }
      if (label.minZoom !== undefined && cam.zoom < label.minZoom) {
        continue;
      }
      if (label.maxZoom !== undefined && cam.zoom > label.maxZoom) {
        continue;
      }
      const rx = label.x - cam.centerX;
      const ry = label.y - cam.centerY;
      const rz = label.z ?? 0;

      const clipW = m3 * rx + m7 * ry + m11 * rz + m15;
      if (clipW <= 0) {
        continue;
      }
      const clipX = m0 * rx + m4 * ry + m8 * rz + m12;
      const clipY = m1 * rx + m5 * ry + m9 * rz + m13;
      const ndcX = clipX / clipW;
      const ndcY = clipY / clipW;
      if (ndcX < -1.2 || ndcX > 1.2 || ndcY < -1.2 || ndcY > 1.2) {
        continue;
      }
      const screenX = (ndcX * 0.5 + 0.5) * vw;
      const screenY = (0.5 - ndcY * 0.5) * vh + (label.offsetPxY ?? 0);
      candidates.push({ label, screenX, screenY });
    }

    candidates.sort((a, b) => {
      if (b.label.priority !== a.label.priority) {
        return b.label.priority - a.label.priority;
      }
      return a.label.id < b.label.id ? -1 : a.label.id > b.label.id ? 1 : 0;
    });

    const placedBoxes: ScreenBox2D[] = [];
    const visibleIds: string[] = [];
    const maxGlyphs = Math.min(MAX_LABEL_GLYPHS, Math.floor(outGlyphs.length / LABEL_INSTANCE_FLOATS));
    const invAtlasW = 1 / this.atlasMetrics.atlas.width;
    const invAtlasH = 1 / this.atlasMetrics.atlas.height;
    const ascenderEm = this.atlasMetrics.metrics.ascender;
    const descenderEm = this.atlasMetrics.metrics.descender;
    const lineHeightEm = this.atlasMetrics.metrics.lineHeight;

    let glyphCount = 0;

    for (const candidate of candidates) {
      const { label, screenX, screenY } = candidate;
      const fontSizePx =
        label.fontSizePx !== undefined && Number.isFinite(label.fontSizePx) && label.fontSizePx > 0
          ? label.fontSizePx
          : DEFAULT_LABEL_FONT_SIZE_PX;

      const shaped = shapeUtf8Text(label.text, fontSizePx, lineHeightEm, this.glyphMap, this.fallbackGlyph);
      if (shaped.glyphs.length === 0) {
        continue;
      }

      const startX = screenX - shaped.widthPx * 0.5;
      const baselineY = screenY + (ascenderEm + descenderEm) * 0.5 * fontSizePx;
      const box: ScreenBox2D = {
        minX: startX - DEFAULT_LABEL_COLLISION_PAD_PX,
        minY: baselineY - ascenderEm * fontSizePx - DEFAULT_LABEL_COLLISION_PAD_PX,
        maxX: startX + shaped.widthPx + DEFAULT_LABEL_COLLISION_PAD_PX,
        maxY: baselineY - descenderEm * fontSizePx + DEFAULT_LABEL_COLLISION_PAD_PX,
      };

      // Reject if completely off-screen.
      if (box.maxX < 0 || box.minX > vw || box.maxY < 0 || box.minY > vh) {
        continue;
      }

      let collides = false;
      for (const existing of placedBoxes) {
        if (boxesOverlap(box, existing)) {
          collides = true;
          break;
        }
      }
      if (collides) {
        continue;
      }
      if (glyphCount + shaped.glyphs.length > maxGlyphs) {
        break;
      }

      placedBoxes.push(box);
      visibleIds.push(label.id);

      const fill = label.color ?? DEFAULT_FILL;
      const halo = label.haloColor ?? DEFAULT_HALO;

      for (const g of shaped.glyphs) {
        const ab = g.metric.atlasBounds;
        if (ab === undefined) {
          continue;
        }
        const base = glyphCount * LABEL_INSTANCE_FLOATS;
        outGlyphs[base] = startX + g.xPx;
        outGlyphs[base + 1] = baselineY + g.yPx;
        outGlyphs[base + 2] = g.wPx;
        outGlyphs[base + 3] = g.hPx;

        outGlyphs[base + 4] = ab.left * invAtlasW;
        outGlyphs[base + 5] = ab.bottom * invAtlasH;
        outGlyphs[base + 6] = ab.right * invAtlasW;
        outGlyphs[base + 7] = ab.top * invAtlasH;

        outGlyphs[base + 8] = fill[0];
        outGlyphs[base + 9] = fill[1];
        outGlyphs[base + 10] = fill[2];
        outGlyphs[base + 11] = fill[3];

        outGlyphs[base + 12] = halo[0];
        outGlyphs[base + 13] = halo[1];
        outGlyphs[base + 14] = halo[2];
        outGlyphs[base + 15] = halo[3];

        glyphCount += 1;
      }
    }

    outUniform[0] = vw;
    outUniform[1] = vh;
    outUniform[2] = this.atlasMetrics.atlas.distanceRange;
    // Halo width in normalized MSDF distance units.
    outUniform[3] = 0.22;
    outUniform[4] = 0;
    outUniform[5] = 0;
    outUniform[6] = 0;
    outUniform[7] = 0;

    this.lastKey = key;
    this.lastGlyphCount = glyphCount;
    this.lastVisibleIds = visibleIds;

    return {
      glyphCount,
      visibleLabelIds: visibleIds,
      changed: true,
    };
  }

  /**
   * Rebuilds the codepoint lookup map from `this.atlasMetrics`.
   */
  private rebuildGlyphMap(): void {
    this.glyphMap.clear();
    for (const g of this.atlasMetrics.glyphs) {
      this.glyphMap.set(g.codepoint, g);
    }
    this.fallbackGlyph = this.glyphMap.get(63) ?? this.atlasMetrics.glyphs.find((g) => g.atlasBounds !== undefined);
  }
}

/**
 * Checks whether two {@link PlanCacheKey} snapshots are identical.
 *
 * @param a - Previous key.
 * @param b - Current key.
 * @returns `true` when every field matches.
 */
function cacheKeysEqual(a: PlanCacheKey, b: PlanCacheKey): boolean {
  return (
    a.centerX === b.centerX &&
    a.centerY === b.centerY &&
    a.zoom === b.zoom &&
    a.bearingDeg === b.bearingDeg &&
    a.pitchDeg === b.pitchDeg &&
    a.viewportWidth === b.viewportWidth &&
    a.viewportHeight === b.viewportHeight &&
    a.labelsVersion === b.labelsVersion &&
    a.atlasVersion === b.atlasVersion
  );
}
