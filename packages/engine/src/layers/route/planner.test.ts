import { describe, expect, it } from "vitest";
import {
  MapFrameTable,
  TILE_YD,
  clientToEnginePlane,
  clientZToEngineZ,
  type MapFrame,
} from "../../tiles/client-frame.js";
import {
  AIR_SAMPLE_SPACING_YD,
  COARSEN_TARGET_SAMPLES,
  MAX_ROUTE_LEGS,
  MAX_ROUTE_SAMPLES,
  ROUTE_EMPHASIS_TWEEN_MS,
  ROUTE_SAMPLE_BYTES,
  ROUTE_SAMPLE_SPACING_YD,
  ROUTE_SEGMENT_BYTES,
  RouteEmphasis,
  SAMPLE_FLAG_BLEND,
  SAMPLE_FLAG_PIECE_START,
  SAMPLE_FLAG_STOP_MARKER,
  SAMPLE_FLAG_TERRAIN_CLAMP,
  SAMPLE_KIND_AIR,
  SAMPLE_KIND_MASK,
  SAMPLE_KIND_TERRAIN,
  SAMPLE_STYLE_MASK,
  SAMPLE_STYLE_SHIFT,
  SEGMENT_FLAG_DASHED,
  SEGMENT_FLAG_GROUND,
  SEGMENT_FLAG_HIGHLIGHT,
  SEGMENT_FLAG_LIFT,
  SEGMENT_FLAG_RING,
  SEGMENT_FLAG_STUB,
  SEGMENT_FLAG_TRANSFER_ARC,
  SEGMENT_STYLE_MASK,
  STOP_LEG_INDEX,
  TERMINAL_BLEND_YD,
  buildRoutePlan,
  transferArcB,
  transferArcRaise,
  type RoutePlan,
} from "./planner.js";
import {
  GENERIC_ROUTE_STYLE,
  ROUTE_STYLES,
  SNAP_STUB_STYLE,
  STYLE_INDEX_GENERIC,
  STYLE_INDEX_SNAP_STUB,
  TRANSFER_ARC_STYLE,
  routeStyleOf,
} from "./styles.js";
import { ROUTE_MODES, RouteInputError, type RouteOverlayInput, type RouteOverlayLeg } from "./types.js";

/** Synthetic two-map frame table (invented map ids 9001 and 9002). */
const FRAME_A: MapFrame = {
  mapId: 9001,
  worldX: 0,
  worldY: 0,
  footprint: { minX: 0, maxX: 63, minY: 0, maxY: 63 },
  displayBaselineZ: 10,
};

const FRAME_B: MapFrame = {
  mapId: 9002,
  worldX: 64,
  worldY: 0,
  footprint: { minX: 0, maxX: 63, minY: 0, maxY: 63 },
  displayBaselineZ: -20,
};

const FRAMES = new MapFrameTable([FRAME_A, FRAME_B]);

/** Decoded view of one 32-byte sample record. */
interface DecodedSample {
  readonly x: number;
  readonly y: number;
  readonly b: number;
  readonly zEngine: number;
  readonly arc: number;
  readonly legIndex: number;
  readonly neighbourIndex: number;
  readonly flags: number;
  readonly blendWeight: number;
}

/** Decoded view of one 16-byte segment record. */
interface DecodedSegment {
  readonly firstSample: number;
  readonly flags: number;
  readonly arcLength: number;
  readonly widthPx: number;
}

/**
 * Decodes one packed sample record from a {@link RoutePlan}.
 *
 * @param plan - Route plan.
 * @param index - Sample index.
 * @returns Decoded sample fields.
 */
function readSample(plan: RoutePlan, index: number): DecodedSample {
  const view = new DataView(plan.samples, index * ROUTE_SAMPLE_BYTES, ROUTE_SAMPLE_BYTES);
  const word5 = view.getUint32(20, true);
  return {
    x: view.getFloat32(0, true),
    y: view.getFloat32(4, true),
    b: view.getFloat32(8, true),
    zEngine: view.getFloat32(12, true),
    arc: view.getFloat32(16, true),
    legIndex: word5 & 0xffff,
    neighbourIndex: (word5 >>> 16) & 0xffff,
    flags: view.getUint32(24, true),
    blendWeight: view.getFloat32(28, true),
  };
}

/**
 * Decodes one packed segment record from a {@link RoutePlan}.
 *
 * @param plan - Route plan.
 * @param index - Segment index.
 * @returns Decoded segment fields.
 */
function readSegment(plan: RoutePlan, index: number): DecodedSegment {
  const view = new DataView(plan.segments, index * ROUTE_SEGMENT_BYTES, ROUTE_SEGMENT_BYTES);
  return {
    firstSample: view.getUint32(0, true),
    flags: view.getUint32(4, true),
    arcLength: view.getFloat32(8, true),
    widthPx: view.getFloat32(12, true),
  };
}

/**
 * Deterministic 32-bit PRNG (Mulberry32) for seeded property tests.
 *
 * @param seed - Initial 32-bit seed.
 * @returns Function returning floats in `[0, 1)`.
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("ROUTE_STYLES and routeStyleOf", () => {
  it("covers every ROUTE_MODES entry with valid style fields and index matching Table 4.1 order", () => {
    expect(Object.keys(ROUTE_STYLES)).toEqual([...ROUTE_MODES]);
    ROUTE_MODES.forEach((mode, expectedIndex) => {
      const lookup = routeStyleOf(mode);
      expect(lookup.known).toBe(true);
      expect(lookup.index).toBe(expectedIndex);
      expect(lookup.style).toBe(ROUTE_STYLES[mode]);
      expect(lookup.style.colour).toMatch(/^#[0-9A-F]{6}$/);
    });
  });

  it("maps unknown modes to GENERIC_ROUTE_STYLE with index 255", () => {
    const lookup = routeStyleOf("teleporter-v2");
    expect(lookup.known).toBe(false);
    expect(lookup.index).toBe(STYLE_INDEX_GENERIC);
    expect(lookup.style).toBe(GENERIC_ROUTE_STYLE);
    expect(lookup.style.colour).toBe("#808080");
    expect(lookup.style.widthPx).toBe(3);
  });
});

describe("buildRoutePlan conversion, densification, cap and topology", () => {
  it("converts points on a two-map synthetic frame table (9001, 9002) matching clientToEnginePlane", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [
            { mapId: 9001, points: new Float64Array([100, 200, 50, 100, 198, 52]) },
            { mapId: 9002, points: new Float64Array([-40, 80, 15, -42, 80, 17]) },
          ],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    const p0 = clientToEnginePlane(FRAME_A, 100, 200);
    const p1 = clientToEnginePlane(FRAME_A, 100, 198);
    const p2 = clientToEnginePlane(FRAME_B, -40, 80);
    const p3 = clientToEnginePlane(FRAME_B, -42, 80);

    expect(plan.origin.x).toBe(Math.floor(p0.x / TILE_YD) * TILE_YD);
    expect(plan.origin.y).toBe(Math.floor(p0.y / TILE_YD) * TILE_YD);
    expect(plan.sampleCount).toBe(4);

    const expected = [
      { p: p0, z: clientZToEngineZ(FRAME_A, 50) },
      { p: p1, z: clientZToEngineZ(FRAME_A, 52) },
      { p: p2, z: clientZToEngineZ(FRAME_B, 15) },
      { p: p3, z: clientZToEngineZ(FRAME_B, 17) },
    ];
    expected.forEach((exp, i) => {
      const s = readSample(plan, i);
      expect(plan.origin.x + s.x).toBeCloseTo(exp.p.x, 2);
      expect(plan.origin.y + s.y).toBeCloseTo(exp.p.y, 2);
      expect(s.zEngine).toBeCloseTo(exp.z, 3);
    });
  });

  it("densifies ground at most 2.0 yd and air at most 50 yd, with exact 2.0 yd boundary adding no midpoint", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 20, 0, -2.0, 20, 0, -7.0, 25]) }],
          highlightRanges: [],
        },
        {
          mode: "flight",
          geometry: "path",
          pieces: [{ mapId: 9002, points: new Float64Array([0, 0, 100, 0, -125, 100]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    expect(plan.spacingYd).toBe(ROUTE_SAMPLE_SPACING_YD);

    // Leg 0: [0,0] -> [0,-2] is exactly 2.0 yd (1 step), [0,-2] -> [0,-7] is 5.0 yd (ceil(5/2) = 3 steps).
    const walkPoints = plan.legPointSamples[0] as Uint32Array;
    expect(walkPoints[1] as number).toBe((walkPoints[0] as number) + 1);
    expect(walkPoints[2] as number).toBe((walkPoints[1] as number) + 3);

    // Check every ground segment length <= 2.0 yd and every air segment length <= 50 yd.
    for (let i = 0; i < plan.segmentCount; i += 1) {
      const seg = readSegment(plan, i);
      const a = readSample(plan, seg.firstSample);
      const b = readSample(plan, seg.firstSample + 1);
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      if ((seg.flags & SEGMENT_FLAG_GROUND) !== 0) {
        expect(dist).toBeLessThanOrEqual(ROUTE_SAMPLE_SPACING_YD + 1e-4);
      } else {
        expect(dist).toBeLessThanOrEqual(AIR_SAMPLE_SPACING_YD + 1e-4);
      }
    }
  });

  it("coarsens a 200,000 yd route to at most 65,536 samples and reports spacing 200000 / 60000", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10, 0, -200_000, 10]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    expect(plan.sampleCount).toBeLessThanOrEqual(MAX_ROUTE_SAMPLES);
    expect(plan.spacingYd).toBeCloseTo(200_000 / COARSEN_TARGET_SAMPLES, 10);
  });

  it("produces no segment between stops when no legs connect them", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10, 0, -4, 10]) }],
          highlightRanges: [],
        },
      ],
      stops: [
        { mapId: 9001, requested: { x: 0, y: 0, z: 10 }, snapped: { x: 0, y: 0, z: 10 }, stub: false },
        { mapId: 9001, requested: { x: 0, y: -4, z: 10 }, snapped: { x: 0, y: -4, z: 10 }, stub: false },
        { mapId: 9002, requested: { x: 50, y: 50, z: 10 }, snapped: { x: 50, y: 50, z: 10 }, stub: false },
      ],
    };
    const plan = buildRoutePlan(input, FRAMES);
    // Only the 2 ground segments from leg 0 exist; zero segments connect stops.
    expect(plan.segmentCount).toBe(2);
    for (let i = 0; i < plan.segmentCount; i += 1) {
      const seg = readSegment(plan, i);
      const a = readSample(plan, seg.firstSample);
      const b = readSample(plan, seg.firstSample + 1);
      expect(a.legIndex).toBe(0);
      expect(b.legIndex).toBe(0);
    }
  });

  it("emits two rings and one transfer arc for a cross-map points boat leg, and only rings for portal", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "boat",
          geometry: "points",
          pieces: [
            { mapId: 9001, points: new Float64Array([0, 0, 20]) },
            { mapId: 9002, points: new Float64Array([0, 0, 40]) },
          ],
          highlightRanges: [],
        },
        {
          mode: "portal",
          geometry: "points",
          pieces: [
            { mapId: 9001, points: new Float64Array([10, 10, 25]) },
            { mapId: 9002, points: new Float64Array([10, 10, 25]) },
          ],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    let boatRings = 0;
    let boatArcSegments = 0;
    let portalRings = 0;
    let portalArcSegments = 0;
    const boatStyleIdx = routeStyleOf("boat").index;
    const portalStyleIdx = routeStyleOf("portal").index;

    for (let i = 0; i < plan.segmentCount; i += 1) {
      const seg = readSegment(plan, i);
      const styleIdx = seg.flags & SEGMENT_STYLE_MASK;
      const isRing = (seg.flags & SEGMENT_FLAG_RING) !== 0;
      const isArc = (seg.flags & SEGMENT_FLAG_TRANSFER_ARC) !== 0;
      if (styleIdx === boatStyleIdx) {
        if (isRing) {
          boatRings += 1;
        }
        if (isArc) {
          boatArcSegments += 1;
          expect(seg.flags & SEGMENT_FLAG_DASHED).not.toBe(0);
          expect(seg.widthPx).toBe(TRANSFER_ARC_STYLE.widthPx);
          expect(seg.arcLength).toBeGreaterThan(0);
        }
      } else if (styleIdx === portalStyleIdx) {
        if (isRing) {
          portalRings += 1;
        }
        if (isArc) {
          portalArcSegments += 1;
        }
      }
    }
    expect(boatRings).toBe(2);
    expect(boatArcSegments).toBeGreaterThanOrEqual(1);
    expect(portalRings).toBe(2);
    expect(portalArcSegments).toBe(0);
  });

  it("drops a piece on a map without a frame and lists its leg in skippedLegs", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9999, points: new Float64Array([0, 0, 10, 5, 5, 10]) }],
          highlightRanges: [],
        },
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10, 0, -2, 10]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    expect(plan.skippedLegs).toEqual([0]);
    expect(plan.legBounds[0]).toBeNull();
    expect(plan.legBounds[1]).not.toBeNull();
  });

  it("counts unknown modes, styles them generic and never throws", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "mystery-mount",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10, 0, -2, 10]) }],
          highlightRanges: [],
        },
        {
          mode: "mystery-mount",
          geometry: "straight",
          pieces: [{ mapId: 9001, points: new Float64Array([10, 0, 10, 10, -2, 10]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    expect(plan.unknownModes).toEqual({ count: 2, modes: ["mystery-mount"] });
    const seg = readSegment(plan, 0);
    expect(seg.flags & SEGMENT_STYLE_MASK).toBe(STYLE_INDEX_GENERIC);
    expect(seg.widthPx).toBe(GENERIC_ROUTE_STYLE.widthPx);
  });

  it("handles zero-length segments without producing NaN", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([10, 20, 30, 10, 20, 30]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    expect(plan.sampleCount).toBe(2);
    expect(plan.segmentCount).toBe(1);
    for (let i = 0; i < plan.sampleCount; i += 1) {
      const s = readSample(plan, i);
      expect(Number.isFinite(s.x)).toBe(true);
      expect(Number.isFinite(s.y)).toBe(true);
      expect(Number.isFinite(s.zEngine)).toBe(true);
      expect(Number.isFinite(s.arc)).toBe(true);
    }
  });
});

describe("RouteInputError validation", () => {
  it("rejects non-finite point coordinates", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, Number.NaN, 10, 2, 0, 10]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    expect(() => buildRoutePlan(input, FRAMES)).toThrow(RouteInputError);
  });

  it("rejects coordinate counts not a multiple of 3", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10, 1, 2]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    expect(() => buildRoutePlan(input, FRAMES)).toThrow(RouteInputError);
  });

  it("rejects path and straight pieces with fewer than 2 points", () => {
    for (const geometry of ["path", "straight"] as const) {
      const input: RouteOverlayInput = {
        legs: [
          {
            mode: "walk",
            geometry,
            pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10]) }],
            highlightRanges: [],
          },
        ],
        stops: [],
      };
      expect(() => buildRoutePlan(input, FRAMES)).toThrow(RouteInputError);
    }
  });

  it("rejects points pieces with other than 1 point (0 or 2)", () => {
    for (const points of [new Float64Array([]), new Float64Array([0, 0, 10, 1, 1, 10])]) {
      const input: RouteOverlayInput = {
        legs: [{ mode: "portal", geometry: "points", pieces: [{ mapId: 9001, points }], highlightRanges: [] }],
        stops: [],
      };
      expect(() => buildRoutePlan(input, FRAMES)).toThrow(RouteInputError);
    }
  });

  it("accepts exactly 256 legs and rejects 257 legs", () => {
    const makeLeg = (): RouteOverlayLeg => ({
      mode: "walk",
      geometry: "path",
      pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10, 0, -1, 10]) }],
      highlightRanges: [],
    });
    const okLegs = Array.from({ length: MAX_ROUTE_LEGS }, makeLeg);
    expect(() => buildRoutePlan({ legs: okLegs, stops: [] }, FRAMES)).not.toThrow();
    const tooMany = Array.from({ length: MAX_ROUTE_LEGS + 1 }, makeLeg);
    expect(() => buildRoutePlan({ legs: tooMany, stops: [] }, FRAMES)).toThrow(RouteInputError);
  });

  it("rejects a stop with a non-finite coordinate", () => {
    const input: RouteOverlayInput = {
      legs: [],
      stops: [
        {
          mapId: 9001,
          requested: { x: 0, y: 0, z: Number.POSITIVE_INFINITY },
          snapped: { x: 0, y: 0, z: 10 },
          stub: true,
        },
      ],
    };
    expect(() => buildRoutePlan(input, FRAMES)).toThrow(RouteInputError);
  });

  it("aggregates three faults into one RouteInputError listing all three problems", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10]) }],
          highlightRanges: [],
        },
        {
          mode: "portal",
          geometry: "points",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 10, 1, 1, 10]) }],
          highlightRanges: [],
        },
      ],
      stops: [
        {
          mapId: 9001,
          requested: { x: Number.NaN, y: 0, z: null },
          snapped: { x: 0, y: 0, z: 10 },
          stub: false,
        },
      ],
    };
    let caught: unknown;
    try {
      buildRoutePlan(input, FRAMES);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RouteInputError);
    const err = caught as RouteInputError;
    expect(err.name).toBe("RouteInputError");
    expect(err.problems).toHaveLength(3);
    expect(err.message).toBe(err.problems.join("; "));
  });
});

describe("Segment ordering, highlight ranges, terminal blend and record layouts", () => {
  it("sorts segments in ascending mean F z and sets bit 14 exactly on highlightRanges [1, 2]", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [
            {
              mapId: 9001,
              // Point 0 (z=100) -> Point 1 (z=50) -> Point 2 (z=10) -> Point 3 (z=80)
              points: new Float64Array([0, 0, 100, 0, -4, 50, 0, -10, 10, 0, -14, 80]),
            },
          ],
          highlightRanges: [{ from: 1, to: 2 }],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    const ptSamples = plan.legPointSamples[0] as Uint32Array;
    const s1 = ptSamples[1] as number;
    const s2 = ptSamples[2] as number;
    expect(s2).toBeGreaterThan(s1);

    let prevMeanZ = -Infinity;
    let highlightedCount = 0;
    for (let i = 0; i < plan.segmentCount; i += 1) {
      const seg = readSegment(plan, i);
      const a = readSample(plan, seg.firstSample);
      const b = readSample(plan, seg.firstSample + 1);
      // Convert engine Z back to F z (+ displayBaselineZ = +10) to verify ascending mean F z.
      const meanFz = (a.zEngine + b.zEngine) * 0.5 + FRAME_A.displayBaselineZ;
      expect(meanFz).toBeGreaterThanOrEqual(prevMeanZ - 1e-4);
      prevMeanZ = meanFz;

      const isInsideRange = seg.firstSample >= s1 && seg.firstSample < s2;
      const hasBit14 = (seg.flags & SEGMENT_FLAG_HIGHLIGHT) !== 0;
      expect(hasBit14).toBe(isInsideRange);
      if (hasBit14) {
        highlightedCount += 1;
      }
    }
    expect(highlightedCount).toBe(s2 - s1);
  });

  it("blends air samples linearly from 0 to 1 within 30 yd of a touching ground end and keeps weight 1 beyond 30 yd", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 20, 0, -10, 20]) }],
          highlightRanges: [],
        },
        {
          mode: "flight",
          geometry: "path",
          // Starts at (0, -10), runs 100 yd with explicit points at 0, 15, 30, 60, 100 yd.
          pieces: [
            {
              mapId: 9001,
              points: new Float64Array([0, -10, 20, 0, -25, 50, 0, -40, 80, 0, -70, 80, 0, -110, 20]),
            },
          ],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    const walkPoints = plan.legPointSamples[0] as Uint32Array;
    const walkEndSample = walkPoints[1] as number;

    const flightSamples: DecodedSample[] = [];
    for (let i = 0; i < plan.sampleCount; i += 1) {
      const s = readSample(plan, i);
      if (s.legIndex === 1) {
        flightSamples.push(s);
      }
    }
    expect(flightSamples.length).toBeGreaterThanOrEqual(5);

    for (const s of flightSamples) {
      if (s.arc < TERMINAL_BLEND_YD - 1e-4) {
        expect(s.flags & SAMPLE_FLAG_BLEND).not.toBe(0);
        expect(s.neighbourIndex).toBe(walkEndSample);
        expect(s.blendWeight).toBeCloseTo(s.arc / TERMINAL_BLEND_YD, 4);
      } else {
        expect(s.flags & SAMPLE_FLAG_BLEND).toBe(0);
        expect(s.blendWeight).toBeCloseTo(1, 5);
      }
    }
  });

  it("computes transferArcRaise as 0 at scale = 0 and 0.15 * L at midpoint in 3D, and bows transferArcB", () => {
    expect(transferArcRaise(0.5, 200, 0)).toBe(0);
    expect(transferArcRaise(0.5, 200, -1)).toBe(0);
    expect(transferArcRaise(0.5, 200, 1)).toBeCloseTo(30, 6);
    expect(transferArcRaise(0, 200, 1)).toBe(0);
    expect(transferArcRaise(1, 200, 1)).toBe(0);

    expect(transferArcB(0, 10, 30)).toBeCloseTo(10, 6);
    expect(transferArcB(1, 10, 30)).toBeCloseTo(30, 6);
    expect(transferArcB(0.5, 10, 30)).toBeCloseTo(30, 6);
  });

  it("packs all sample and segment DataView fields for a hand-built two-leg input with elevator and stop stub", () => {
    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "steep",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, 0, 5, 0, -2, 15]) }],
          highlightRanges: [],
        },
        {
          mode: "elevator",
          geometry: "path",
          pieces: [{ mapId: 9001, points: new Float64Array([0, -2, 15, 0, -2, 45]) }],
          highlightRanges: [],
        },
      ],
      stops: [
        {
          mapId: 9001,
          requested: { x: 0, y: 2, z: null },
          snapped: { x: 0, y: 0, z: 5 },
          stub: true,
        },
      ],
    };
    const plan = buildRoutePlan(input, FRAMES);
    const steepIdx = routeStyleOf("steep").index;
    const elevatorIdx = routeStyleOf("elevator").index;

    // Sample 0: start of steep leg (zRaw=5, baseline=10 -> zEngine=-5 <= 0 -> terrain clamp candidate).
    const s0 = readSample(plan, 0);
    expect(s0.legIndex).toBe(0);
    expect(s0.flags & SAMPLE_KIND_MASK).toBe(SAMPLE_KIND_TERRAIN);
    expect(s0.flags & SAMPLE_FLAG_PIECE_START).not.toBe(0);
    expect(s0.flags & SAMPLE_FLAG_TERRAIN_CLAMP).not.toBe(0);
    expect((s0.flags & SAMPLE_STYLE_MASK) >>> SAMPLE_STYLE_SHIFT).toBe(steepIdx);
    expect(s0.b).toBe(0);
    expect(s0.zEngine).toBeCloseTo(-5, 4);
    expect(s0.arc).toBe(0);
    expect(s0.blendWeight).toBe(1);

    // Stop marker sample exists with legIndex 0xFFFF and SAMPLE_FLAG_STOP_MARKER.
    const allSamples = Array.from({ length: plan.sampleCount }, (_, i) => readSample(plan, i));
    const stopMarkers = allSamples.filter((s) => (s.flags & SAMPLE_FLAG_STOP_MARKER) !== 0);
    expect(stopMarkers).toHaveLength(1);
    expect(stopMarkers[0]?.legIndex).toBe(STOP_LEG_INDEX);

    // Segments include steep (ground + dashed), elevator (lift), and stub (stub + dashed + ground).
    const allSegments = Array.from({ length: plan.segmentCount }, (_, i) => readSegment(plan, i));
    const steepSeg = allSegments.find((seg) => (seg.flags & SEGMENT_STYLE_MASK) === steepIdx);
    const liftSeg = allSegments.find((seg) => (seg.flags & SEGMENT_STYLE_MASK) === elevatorIdx);
    const stubSeg = allSegments.find((seg) => (seg.flags & SEGMENT_STYLE_MASK) === STYLE_INDEX_SNAP_STUB);

    expect(steepSeg).toBeDefined();
    expect((steepSeg?.flags ?? 0) & SEGMENT_FLAG_GROUND).not.toBe(0);
    expect((steepSeg?.flags ?? 0) & SEGMENT_FLAG_DASHED).not.toBe(0);
    expect(steepSeg?.widthPx).toBe(ROUTE_STYLES.steep.widthPx);

    expect(liftSeg).toBeDefined();
    expect((liftSeg?.flags ?? 0) & SEGMENT_FLAG_LIFT).not.toBe(0);
    expect(liftSeg?.widthPx).toBe(ROUTE_STYLES.elevator.widthPx);

    expect(stubSeg).toBeDefined();
    expect((stubSeg?.flags ?? 0) & SEGMENT_FLAG_STUB).not.toBe(0);
    expect((stubSeg?.flags ?? 0) & SEGMENT_FLAG_DASHED).not.toBe(0);
    expect(stubSeg?.widthPx).toBe(SNAP_STUB_STYLE.widthPx);
  });
});

describe("RouteEmphasis tween state", () => {
  it("stays idle at rest, runs for 150 ms after hover/select changes, and matches values at 0, 75 and 150 ms", () => {
    const emphasis = new RouteEmphasis(3);
    const rest = emphasis.step(0);
    expect(rest.running).toBe(false);
    expect(Array.from(rest.widthFactors)).toEqual([1, 1, 1]);
    expect(Array.from(rest.brightnesses)).toEqual([1, 1, 1]);
    expect(Array.from(rest.alphas)).toEqual([1, 1, 1]);

    emphasis.setSelected(1, 100);
    const at0 = emphasis.step(100);
    expect(at0).toBe(rest); // Reuses state object (allocation-free)
    expect(at0.running).toBe(true);
    expect(at0.widthFactors[1]).toBeCloseTo(1.0, 5);
    expect(at0.brightnesses[1]).toBeCloseTo(1.0, 5);
    expect(at0.alphas[0]).toBeCloseTo(1.0, 5);

    const at75 = emphasis.step(100 + ROUTE_EMPHASIS_TWEEN_MS / 2);
    expect(at75.running).toBe(true);
    expect(at75.widthFactors[1]).toBeCloseTo(1.3, 5);
    expect(at75.brightnesses[1]).toBeCloseTo(1.125, 5);
    expect(at75.alphas[0]).toBeCloseTo(0.8, 5);
    expect(at75.alphas[1]).toBeCloseTo(1.0, 5);
    expect(at75.alphas[2]).toBeCloseTo(0.8, 5);

    const at150 = emphasis.step(100 + ROUTE_EMPHASIS_TWEEN_MS);
    expect(at150.running).toBe(false);
    expect(at150.widthFactors[1]).toBeCloseTo(1.6, 5);
    expect(at150.brightnesses[1]).toBeCloseTo(1.25, 5);
    expect(at150.alphas[0]).toBeCloseTo(0.6, 5);
    expect(at150.alphas[1]).toBeCloseTo(1.0, 5);
    expect(at150.alphas[2]).toBeCloseTo(0.6, 5);

    const after = emphasis.step(500);
    expect(after.running).toBe(false);
  });

  it("raises width and brightness on setHovered while keeping alphas at 1", () => {
    const emphasis = new RouteEmphasis(3);
    emphasis.setHovered(2, 100);

    const at0 = emphasis.step(100);
    expect(at0.running).toBe(true);
    expect(at0.widthFactors[2]).toBeCloseTo(1.0, 5);
    expect(at0.brightnesses[2]).toBeCloseTo(1.0, 5);
    expect(Array.from(at0.alphas)).toEqual([1, 1, 1]);

    const at75 = emphasis.step(100 + ROUTE_EMPHASIS_TWEEN_MS / 2);
    expect(at75.running).toBe(true);
    expect(at75.widthFactors[2]).toBeCloseTo(1.3, 5);
    expect(at75.brightnesses[2]).toBeCloseTo(1.125, 5);
    expect(at75.widthFactors[0]).toBeCloseTo(1.0, 5);
    expect(Array.from(at75.alphas)).toEqual([1, 1, 1]);

    const at150 = emphasis.step(100 + ROUTE_EMPHASIS_TWEEN_MS);
    expect(at150.running).toBe(false);
    expect(at150.widthFactors[2]).toBeCloseTo(1.6, 5);
    expect(at150.brightnesses[2]).toBeCloseTo(1.25, 5);
    expect(at150.widthFactors[0]).toBeCloseTo(1.0, 5);
    expect(Array.from(at150.alphas)).toEqual([1, 1, 1]);

    // Clearing hover tweens back to rest; out-of-range index stays idle.
    emphasis.setHovered(null, 300);
    const cleared = emphasis.step(300 + ROUTE_EMPHASIS_TWEEN_MS);
    expect(cleared.running).toBe(false);
    expect(Array.from(cleared.widthFactors)).toEqual([1, 1, 1]);
    expect(Array.from(cleared.brightnesses)).toEqual([1, 1, 1]);
    expect(Array.from(cleared.alphas)).toEqual([1, 1, 1]);

    emphasis.setHovered(99, 500);
    expect(emphasis.step(500).running).toBe(false);
  });

  it("rejects negative or non-integer legCount", () => {
    expect(() => new RouteEmphasis(-1)).toThrow(RangeError);
    expect(() => new RouteEmphasis(1.5)).toThrow(RangeError);
  });
});

describe("Seeded property tests for buildRoutePlan", () => {
  it("never exceeds MAX_ROUTE_SAMPLES, never joins two legs, and preserves monotonic arc along each piece", () => {
    const rng = mulberry32(0x5eed1234);
    const modes = [...ROUTE_MODES, "custom-unknown"];
    for (let trial = 0; trial < 25; trial += 1) {
      const legCount = 1 + Math.floor(rng() * 8);
      const legs: RouteOverlayLeg[] = [];
      for (let l = 0; l < legCount; l += 1) {
        const mode = modes[Math.floor(rng() * modes.length)] as string;
        const isPoints = mode === "portal" || mode === "hearthstone" || rng() < 0.2;
        if (isPoints) {
          const pieces = [
            { mapId: 9001, points: new Float64Array([rng() * 500, rng() * 500, rng() * 100]) },
            { mapId: 9002, points: new Float64Array([rng() * 500, rng() * 500, rng() * 100]) },
          ];
          legs.push({ mode, geometry: "points", pieces, highlightRanges: [] });
        } else {
          const mapId = rng() < 0.5 ? 9001 : 9002;
          const ptCount = 2 + Math.floor(rng() * 6);
          const coords = new Float64Array(ptCount * 3);
          let x = rng() * 200;
          let y = rng() * 200;
          for (let p = 0; p < ptCount; p += 1) {
            x += (rng() - 0.5) * 40;
            y += (rng() - 0.5) * 40;
            coords[p * 3] = x;
            coords[p * 3 + 1] = y;
            coords[p * 3 + 2] = (rng() - 0.2) * 100;
          }
          legs.push({
            mode,
            geometry: rng() < 0.5 ? "path" : "straight",
            pieces: [{ mapId, points: coords }],
            highlightRanges: [],
          });
        }
      }

      const plan = buildRoutePlan({ legs, stops: [] }, FRAMES);
      expect(plan.sampleCount).toBeLessThanOrEqual(MAX_ROUTE_SAMPLES);

      // Every non-ring segment joins consecutive samples of the same leg, never crossing a piece start.
      for (let i = 0; i < plan.segmentCount; i += 1) {
        const seg = readSegment(plan, i);
        if ((seg.flags & SEGMENT_FLAG_RING) !== 0) {
          continue;
        }
        const a = readSample(plan, seg.firstSample);
        const b = readSample(plan, seg.firstSample + 1);
        expect(a.legIndex).toBe(b.legIndex);
        expect(b.flags & SAMPLE_FLAG_PIECE_START).toBe(0);
        expect(b.arc).toBeGreaterThanOrEqual(a.arc - 1e-4);
      }

      // Air samples always keep kind === SAMPLE_KIND_AIR and finite B.
      for (let i = 0; i < plan.sampleCount; i += 1) {
        const s = readSample(plan, i);
        if ((s.flags & SAMPLE_KIND_MASK) === SAMPLE_KIND_AIR) {
          expect(Number.isFinite(s.b)).toBe(true);
        }
      }
    }
  });
});
