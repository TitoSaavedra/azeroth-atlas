/**
 * Pure flush-probe aggregation for the route overlay (part 05 section 8.3, part 00 section 10.4).
 *
 * Groups probed route samples into terrain, clamped-terrain, structure and detail rows, computes per-sample raw gap
 * and pixel-slack excess in displayed yards, and summarizes count, p50, p95 and max per row.
 *
 * No WebGPU, DOM or `@wowmap/engine` value imports; imported only by `engine-bridge.ts` so the shell stays small.
 */

/** Maximum camera pitch in degrees, matching `MAX_PITCH_DEG` in `@wowmap/engine`. */
const MAX_PITCH_DEG = 60;

/** Tangent of the 50-degree walkable-slope bound used in pixel-slack calculation. */
const TAN_50_DEG = Math.tan((50 * Math.PI) / 180);

/** Statistics of one flush row; every field is 0 when `count` is 0. Distances are displayed yards. */
export interface RouteFlushRow {
  /** Number of probed samples assigned to the row. */
  count: number;
  /** Median of the raw gap (expected displayed Z minus picked surface Z). */
  gapP50Yd: number;
  /** 95th percentile of the raw gap. */
  gapP95Yd: number;
  /** Largest raw gap. */
  gapMaxYd: number;
  /** Median of the excess, `max(0, gap - slack)`. */
  excessP50Yd: number;
  /** 95th percentile of the excess (the gated value). */
  excessP95Yd: number;
  /** Largest excess. */
  excessMaxYd: number;
}

/** One probed sample, in input order. */
export interface RouteFlushSample {
  /** Leg index of the sample. */
  leg: number;
  /** Position of the sample in `probeSamples`. */
  index: number;
  /** Kind reported by `RouteProbeSample`. */
  kind: "terrain" | "structure" | "air";
  /** Source kind reported by `RouteProbeSample`. */
  sourceKind: "wmo" | "doodad" | "m2" | "none";
  /** Whether the sample sits on clamped terrain. */
  clamped: boolean;
  /** Layer the pixel picked, or null when nothing was picked. */
  pickedLayer: string | null;
  /** Raw gap in displayed yards; null when the sample was skipped or is air. */
  gapYd: number | null;
  /** Excess beyond the pixel slack in displayed yards; null when the sample was skipped or is air. */
  excessYd: number | null;
}

/** Result of one flush probe. */
export interface RouteFlushReport {
  /** All terrain samples. */
  terrain: RouteFlushRow;
  /** The clamped sub-row of `terrain`. */
  terrainClamped: RouteFlushRow;
  /** Kind `wmo`, and `m2` whose pixel picks `buildings`. */
  structure: RouteFlushRow;
  /** Other `doodad` and `m2` samples. */
  detail: RouteFlushRow;
  /** Samples whose pixel picks another layer than terrain or buildings. */
  skipped: number;
  /** Samples of kind `air` (excluded from every row). */
  air: number;
  /** One entry per probed sample, in input order. */
  samples: readonly RouteFlushSample[];
}

/** Return type of `window.__wowmapDebug.counters()`: engine counters by dotted name, as on `FpsBadge`. */
export type DebugCounters = Readonly<Record<string, number>>;

/** Structural view of one `RouteProbeSample` accepted by {@link summarizeFlush}. */
export interface FlushProbeSampleInput {
  /** Screen x coordinate in CSS pixels. */
  readonly x: number;
  /** Screen y coordinate in CSS pixels. */
  readonly y: number;
  /** Classified height source of the sample. */
  readonly kind: "terrain" | "structure" | "air";
  /** Placement source kind of the matched surface triangle. */
  readonly sourceKind: "wmo" | "doodad" | "m2" | "none";
  /** Zero-based leg index of the sample. */
  readonly leg: number;
  /** Expected displayed Z in yards. */
  readonly expectedZ: number;
  /** Whether the terrain sample was clamped. */
  readonly clamped: boolean;
}

/** Structural view of one `PickResult` accepted by {@link summarizeFlush}. */
export interface FlushPickInput {
  /** Layer that owns the picked feature. */
  readonly layerId: string;
  /** Engine-plane X in yards. */
  readonly worldX: number;
  /** Engine-plane Y in yards. */
  readonly worldY: number;
  /** Unprojected 3D surface point, or `null` when background or unprojection failed. */
  readonly surface: { readonly x: number; readonly y: number; readonly displayedZ: number } | null;
}

/** Pair of picks at `(px, py)` and its right neighbour `(px + 1, py)` for one probed sample. */
export interface FlushSamplePick {
  /** Pick at the sample pixel `(px, py)`. */
  readonly center: FlushPickInput | null;
  /** Pick at the right neighbour `(px + 1, py)`, used to compute `yardsPerPixel`. */
  readonly right: FlushPickInput | null;
  /** Optional per-sample camera pitch override in degrees; defaults to the `pitchDeg` parameter. */
  readonly pitchDeg?: number;
}

/**
 * Computes an interpolated percentile over an ascending numeric array.
 *
 * @param sorted - Values sorted in ascending order.
 * @param p - Percentile in `[0, 100]`.
 * @returns Interpolated percentile, or `0` when `sorted` is empty.
 */
function percentileSorted(sorted: readonly number[], p: number): number {
  const count = sorted.length;
  if (count === 0) {
    return 0;
  }
  if (count === 1) {
    return sorted[0] ?? 0;
  }
  const rank = (p / 100) * (count - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const lowVal = sorted[low] ?? 0;
  const highVal = sorted[high] ?? 0;
  return lowVal + (highVal - lowVal) * (rank - low);
}

/**
 * Summarizes parallel arrays of raw gaps and excesses into one {@link RouteFlushRow}.
 *
 * @param gaps - Raw gaps in displayed yards.
 * @param excesses - Excess values in displayed yards.
 * @returns Row statistics; every field is `0` when empty.
 */
function buildRow(gaps: readonly number[], excesses: readonly number[]): RouteFlushRow {
  const count = gaps.length;
  if (count === 0) {
    return {
      count: 0,
      gapP50Yd: 0,
      gapP95Yd: 0,
      gapMaxYd: 0,
      excessP50Yd: 0,
      excessP95Yd: 0,
      excessMaxYd: 0,
    };
  }
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const sortedExcesses = [...excesses].sort((a, b) => a - b);
  return {
    count,
    gapP50Yd: percentileSorted(sortedGaps, 50),
    gapP95Yd: percentileSorted(sortedGaps, 95),
    gapMaxYd: sortedGaps[count - 1] ?? 0,
    excessP50Yd: percentileSorted(sortedExcesses, 50),
    excessP95Yd: percentileSorted(sortedExcesses, 95),
    excessMaxYd: sortedExcesses[count - 1] ?? 0,
  };
}

/**
 * Computes the tilt factor `S = clamp(pitchDeg / 60, 0, 1)` matching `tiltFactorFromPitch` in `@wowmap/engine`.
 *
 * @param pitchDeg - Camera pitch in degrees.
 * @returns Tilt factor in `[0, 1]`.
 * @throws {RangeError} When `pitchDeg` is not finite.
 */
function tiltScaleFromPitch(pitchDeg: number): number {
  if (!Number.isFinite(pitchDeg)) {
    throw new RangeError(`pitchDeg must be finite, got ${String(pitchDeg)}`);
  }
  return Math.min(1, Math.max(0, pitchDeg / MAX_PITCH_DEG));
}

/**
 * Computes the engine-plane distance in yards between the center pick and its right neighbour pick.
 *
 * @param center - Pick at `(px, py)`.
 * @param right - Pick at `(px + 1, py)`, or `null`.
 * @returns Non-negative distance in yards (`0` when `right` is absent).
 */
function computeYardsPerPixel(center: FlushPickInput, right: FlushPickInput | null): number {
  if (right === null) {
    return 0;
  }
  const cx = center.surface !== null ? center.surface.x : center.worldX;
  const cy = center.surface !== null ? center.surface.y : center.worldY;
  const rx = right.surface !== null ? right.surface.x : right.worldX;
  const ry = right.surface !== null ? right.surface.y : right.worldY;
  return Math.hypot(rx - cx, ry - cy);
}

/**
 * Aggregates probed route samples and their hidden-route picks into a {@link RouteFlushReport}.
 *
 * Samples of kind `"air"` are excluded and counted in `air`. Samples whose center pixel picks a layer other than
 * `"terrain"` or `"buildings"` (or misses / lacks a surface) are counted in `skipped`. Remaining samples are assigned
 * to `terrain` (with `clamped` samples also recorded in `terrainClamped`), `structure` (`wmo`, or `m2` picking
 * `"buildings"`), or `detail` (other `doodad` and `m2`).
 *
 * @param samples - Probed route samples from `RouteLayer.probeSamples(max)`.
 * @param picks - Pick pairs aligned by index with `samples`.
 * @param pitchDeg - Camera pitch in degrees (used for pixel slack `0.5 * yardsPerPixel * tan(50 deg) * S`). Defaults to `0`.
 * @returns Complete flush report with per-row statistics and per-sample records.
 * @throws {RangeError} When `pitchDeg` is not finite.
 */
export function summarizeFlush(
  samples: readonly FlushProbeSampleInput[],
  picks: readonly (FlushSamplePick | null | undefined)[],
  pitchDeg = 0,
): RouteFlushReport {
  const defaultTilt = tiltScaleFromPitch(pitchDeg);
  const terrainGaps: number[] = [];
  const terrainExcesses: number[] = [];
  const clampedGaps: number[] = [];
  const clampedExcesses: number[] = [];
  const structureGaps: number[] = [];
  const structureExcesses: number[] = [];
  const detailGaps: number[] = [];
  const detailExcesses: number[] = [];
  const outputSamples: RouteFlushSample[] = [];

  let skipped = 0;
  let air = 0;

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (sample === undefined) {
      continue;
    }

    if (sample.kind === "air") {
      air += 1;
      outputSamples.push({
        leg: sample.leg,
        index: i,
        kind: sample.kind,
        sourceKind: sample.sourceKind,
        clamped: sample.clamped,
        pickedLayer: null,
        gapYd: null,
        excessYd: null,
      });
      continue;
    }

    const pickPair = picks[i] ?? null;
    const center = pickPair?.center ?? null;
    const pickedLayer = center?.layerId ?? null;
    const isSurfaceLayer = pickedLayer === "terrain" || pickedLayer === "buildings";

    if (center === null || center.surface === null || !isSurfaceLayer) {
      skipped += 1;
      outputSamples.push({
        leg: sample.leg,
        index: i,
        kind: sample.kind,
        sourceKind: sample.sourceKind,
        clamped: sample.clamped,
        pickedLayer,
        gapYd: null,
        excessYd: null,
      });
      continue;
    }

    const tilt = pickPair?.pitchDeg !== undefined ? tiltScaleFromPitch(pickPair.pitchDeg) : defaultTilt;
    const yardsPerPixel = computeYardsPerPixel(center, pickPair?.right ?? null);
    const slackYd = 0.5 * yardsPerPixel * TAN_50_DEG * tilt;
    const gapYd = sample.expectedZ - center.surface.displayedZ;
    const excessYd = Math.max(0, gapYd - slackYd);

    if (sample.kind === "terrain") {
      terrainGaps.push(gapYd);
      terrainExcesses.push(excessYd);
      if (sample.clamped) {
        clampedGaps.push(gapYd);
        clampedExcesses.push(excessYd);
      }
    } else if (sample.sourceKind === "wmo" || (sample.sourceKind === "m2" && pickedLayer === "buildings")) {
      structureGaps.push(gapYd);
      structureExcesses.push(excessYd);
    } else if (sample.sourceKind === "doodad" || sample.sourceKind === "m2") {
      detailGaps.push(gapYd);
      detailExcesses.push(excessYd);
    } else {
      skipped += 1;
      outputSamples.push({
        leg: sample.leg,
        index: i,
        kind: sample.kind,
        sourceKind: sample.sourceKind,
        clamped: sample.clamped,
        pickedLayer,
        gapYd: null,
        excessYd: null,
      });
      continue;
    }

    outputSamples.push({
      leg: sample.leg,
      index: i,
      kind: sample.kind,
      sourceKind: sample.sourceKind,
      clamped: sample.clamped,
      pickedLayer,
      gapYd,
      excessYd,
    });
  }

  return {
    terrain: buildRow(terrainGaps, terrainExcesses),
    terrainClamped: buildRow(clampedGaps, clampedExcesses),
    structure: buildRow(structureGaps, structureExcesses),
    detail: buildRow(detailGaps, detailExcesses),
    skipped,
    air,
    samples: outputSamples,
  };
}
