import { describe, expect, it } from "vitest";
import { MapFrameTable, TILE_YD, adtOffsetToEnginePlane, type MapFrame } from "../../tiles/client-frame.js";
import { bakedStructureHeight, type PlacementHeightInputs } from "../../tiles/display-height.js";
import { SOURCE_KIND_NOT_FOUND, type WwlkCellPayload } from "../../tiles/walk-cell.js";
import {
  ROUTE_WALK_CACHE_CELLS,
  RouteWalkCache,
  STRUCTURE_MATCH_YD,
  buildCellGrid,
  classifyRoutePlan,
} from "./classify.js";
import {
  ROUTE_SAMPLE_BYTES,
  SAMPLE_KIND_AIR,
  SAMPLE_KIND_MASK,
  SAMPLE_KIND_STRUCTURE,
  SAMPLE_KIND_TERRAIN,
  SAMPLE_SOURCE_MASK,
  SAMPLE_SOURCE_SHIFT,
  buildRoutePlan,
  type RoutePlan,
} from "./planner.js";
import type { RouteOverlayInput } from "./types.js";

/** Synthetic frame placing map 9001 at world cell (4, 4) for ADT (0, 0). */
const FRAME: MapFrame = {
  mapId: 9001,
  worldX: 4,
  worldY: 4,
  footprint: { minX: 0, maxX: 7, minY: 0, maxY: 7 },
  displayBaselineZ: 10,
};

const FRAMES = new MapFrameTable([FRAME]);

/**
 * Converts a cell-local `(localX, localY)` in ADT `(ax, ay)` and raw F z back to frame F `(x, y, z)`.
 *
 * @param ax - ADT column.
 * @param ay - ADT row.
 * @param localX - East offset inside the ADT cell, yards.
 * @param localY - South offset inside the ADT cell, yards.
 * @param zRaw - Raw frame F z, yards.
 * @returns Frame F coordinates `[x, y, z]`.
 */
function cellLocalToClient(
  ax: number,
  ay: number,
  localX: number,
  localY: number,
  zRaw: number,
): [number, number, number] {
  const plane = adtOffsetToEnginePlane(FRAME, ax, ay, localY, localX);
  const fx = (32 + FRAME.worldY) * TILE_YD - plane.y;
  const fy = (32 + FRAME.worldX) * TILE_YD - plane.x;
  return [fx, fy, zRaw];
}

/**
 * Builds a synthetic {@link WwlkCellPayload} containing horizontal rectangular quads (2 triangles each).
 *
 * @param wx - World cell column.
 * @param wy - World cell row.
 * @param quads - Cell-local rectangles with height `zRaw`, baked height `b`, and `sourceKind`.
 * @returns Synthetic walk-cell payload.
 */
function makeCellPayload(
  wx: number,
  wy: number,
  quads: readonly {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly zEngine: number;
    readonly b: number;
    readonly sourceKind: number;
  }[],
): WwlkCellPayload {
  const positions = new Float32Array(quads.length * 4 * 4);
  const indices = new Uint32Array(quads.length * 6);
  const classes = new Uint8Array(quads.length * 2).fill(8);
  const sourceKinds = new Uint8Array(quads.length * 2);

  quads.forEach((q, qi) => {
    const vBase = qi * 4;
    const corners: readonly [number, number][] = [
      [q.minX, q.minY],
      [q.maxX, q.minY],
      [q.maxX, q.maxY],
      [q.minX, q.maxY],
    ];
    corners.forEach(([cx, cy], ci) => {
      const off = (vBase + ci) * 4;
      positions[off] = cx;
      positions[off + 1] = cy;
      positions[off + 2] = q.b;
      positions[off + 3] = q.zEngine;
    });
    const tBase = qi * 2;
    indices[tBase * 3] = vBase;
    indices[tBase * 3 + 1] = vBase + 1;
    indices[tBase * 3 + 2] = vBase + 2;
    indices[(tBase + 1) * 3] = vBase;
    indices[(tBase + 1) * 3 + 1] = vBase + 2;
    indices[(tBase + 1) * 3 + 2] = vBase + 3;
    sourceKinds[tBase] = q.sourceKind;
    sourceKinds[tBase + 1] = q.sourceKind;
  });

  return {
    mapId: FRAME.mapId,
    wx,
    wy,
    raster: null,
    surface: { positions, indices, classes, sourceKinds },
    links: new Float32Array(0),
    linkIds: new Uint32Array(0),
    linkBidirectional: new Uint8Array(0),
    bMin: 0,
    bMax: 100,
    withoutPlacement: quads.filter((q) => q.sourceKind === SOURCE_KIND_NOT_FOUND).length * 2,
  };
}

/**
 * Reads sample `kind`, `sourceKind` and `B` from a {@link RoutePlan}.
 *
 * @param plan - Route plan.
 * @param index - Sample index.
 * @returns Sample classification fields.
 */
function readClassFields(
  plan: RoutePlan,
  index: number,
): {
  readonly kind: number;
  readonly sourceKind: number;
  readonly b: number;
} {
  const view = new DataView(plan.samples, index * ROUTE_SAMPLE_BYTES, ROUTE_SAMPLE_BYTES);
  const flags = view.getUint32(24, true);
  return {
    kind: flags & SAMPLE_KIND_MASK,
    sourceKind: (flags & SAMPLE_SOURCE_MASK) >>> SAMPLE_SOURCE_SHIFT,
    b: view.getFloat32(8, true),
  };
}

describe("classifyRoutePlan", () => {
  it("classifies WMO floor, doodad on it (kind 2 with parent values) and M2 crate with B equal to bakedStructureHeight", () => {
    const wmoInputs: PlacementHeightInputs = { kind: "wmo", positionZ: 20, boundsMaxZ: 80, extentYd: 100 };
    const doodadInputs: PlacementHeightInputs = { kind: "doodad", positionZ: 20, boundsMaxZ: 80, extentYd: 100 };
    const m2Inputs: PlacementHeightInputs = { kind: "m2", positionZ: 15, boundsMaxZ: Number.NaN, extentYd: Number.NaN };

    const zWmoRaw = 40;
    const zDoodadRaw = 42;
    const zM2Raw = 35;

    const bWmo = bakedStructureHeight(zWmoRaw, wmoInputs, FRAME.displayBaselineZ);
    const bDoodad = bakedStructureHeight(zDoodadRaw, doodadInputs, FRAME.displayBaselineZ);
    const bM2 = bakedStructureHeight(zM2Raw, m2Inputs, FRAME.displayBaselineZ);

    const payload = makeCellPayload(FRAME.worldX + 1, FRAME.worldY + 1, [
      { minX: 10, minY: 10, maxX: 20, maxY: 20, zEngine: zWmoRaw - FRAME.displayBaselineZ, b: bWmo, sourceKind: 1 },
      {
        minX: 30,
        minY: 10,
        maxX: 40,
        maxY: 20,
        zEngine: zDoodadRaw - FRAME.displayBaselineZ,
        b: bDoodad,
        sourceKind: 2,
      },
      { minX: 50, minY: 10, maxX: 60, maxY: 20, zEngine: zM2Raw - FRAME.displayBaselineZ, b: bM2, sourceKind: 3 },
    ]);
    const grid = buildCellGrid(payload);

    const pWmo = cellLocalToClient(1, 1, 15, 15, zWmoRaw);
    const pDoodad = cellLocalToClient(1, 1, 35, 15, zDoodadRaw);
    const pM2 = cellLocalToClient(1, 1, 55, 15, zM2Raw);

    const input: RouteOverlayInput = {
      legs: [
        {
          mode: "portal",
          geometry: "points",
          pieces: [
            { mapId: FRAME.mapId, points: new Float64Array(pWmo) },
            { mapId: FRAME.mapId, points: new Float64Array(pDoodad) },
            { mapId: FRAME.mapId, points: new Float64Array(pM2) },
          ],
          highlightRanges: [],
        },
      ],
      stops: [],
    };
    const plan = buildRoutePlan(input, FRAMES);
    const stats = classifyRoutePlan(plan, (mapId, wx, wy) =>
      mapId === grid.mapId && wx === grid.wx && wy === grid.wy ? grid : null,
    );

    expect(stats.structureSamples).toBe(3);
    expect(stats.detailSamples).toBe(2);
    expect(stats.structureWithoutPlacement).toBe(0);
    expect(stats.samplesWithoutOverlay).toBe(0);
    expect(stats.pending).toBe(0);

    const c0 = readClassFields(plan, 0);
    const c1 = readClassFields(plan, 1);
    const c2 = readClassFields(plan, 2);

    expect(c0.kind).toBe(SAMPLE_KIND_STRUCTURE);
    expect(c0.sourceKind).toBe(1);
    expect(c0.b).toBeCloseTo(bWmo, 3);

    expect(c1.kind).toBe(SAMPLE_KIND_STRUCTURE);
    expect(c1.sourceKind).toBe(2);
    expect(c1.b).toBeCloseTo(bDoodad, 3);

    expect(c2.kind).toBe(SAMPLE_KIND_STRUCTURE);
    expect(c2.sourceKind).toBe(3);
    expect(c2.b).toBeCloseTo(bM2, 3);
  });

  it("matches at exact STRUCTURE_MATCH_YD (1.0 yd) and classifies 1.01 yd off as terrain", () => {
    const payload = makeCellPayload(FRAME.worldX + 1, FRAME.worldY + 1, [
      { minX: 10, minY: 10, maxX: 30, maxY: 30, zEngine: 20, b: 25, sourceKind: 1 },
    ]);
    const grid = buildCellGrid(payload);

    // Floor zEngine is 20 -> zRaw is 30. Test exact +1.00 yd (zRaw=31.0) and +1.01 yd (zRaw=31.01).
    const atEdge = cellLocalToClient(1, 1, 20, 20, 30 + STRUCTURE_MATCH_YD);
    const outside = cellLocalToClient(1, 1, 20, 20, 30 + STRUCTURE_MATCH_YD + 0.01);

    const plan = buildRoutePlan(
      {
        legs: [
          {
            mode: "portal",
            geometry: "points",
            pieces: [
              { mapId: FRAME.mapId, points: new Float64Array(atEdge) },
              { mapId: FRAME.mapId, points: new Float64Array(outside) },
            ],
            highlightRanges: [],
          },
        ],
        stops: [],
      },
      FRAMES,
    );
    const stats = classifyRoutePlan(plan, () => grid);
    expect(stats.structureSamples).toBe(1);

    const edgeSample = readClassFields(plan, 0);
    const outSample = readClassFields(plan, 1);
    expect(edgeSample.kind).toBe(SAMPLE_KIND_STRUCTURE);
    expect(edgeSample.b).toBeCloseTo(25, 4);
    expect(outSample.kind).toBe(SAMPLE_KIND_TERRAIN);
    expect(outSample.b).toBe(0);
  });

  it("picks the nearer |dz| between two stacked decks", () => {
    const payload = makeCellPayload(FRAME.worldX + 1, FRAME.worldY + 1, [
      { minX: 10, minY: 10, maxX: 30, maxY: 30, zEngine: 20.0, b: 100, sourceKind: 1 },
      { minX: 10, minY: 10, maxX: 30, maxY: 30, zEngine: 20.8, b: 200, sourceKind: 2 },
    ]);
    const grid = buildCellGrid(payload);

    // Sample zEngine = 20.6 (zRaw = 30.6): 0.6 yd from lower deck, 0.2 yd from upper deck -> picks upper (B = 200).
    const pt = cellLocalToClient(1, 1, 20, 20, 30.6);
    const plan = buildRoutePlan(
      {
        legs: [
          {
            mode: "portal",
            geometry: "points",
            pieces: [{ mapId: FRAME.mapId, points: new Float64Array(pt) }],
            highlightRanges: [],
          },
        ],
        stops: [],
      },
      FRAMES,
    );
    classifyRoutePlan(plan, () => grid);
    const sample = readClassFields(plan, 0);
    expect(sample.kind).toBe(SAMPLE_KIND_STRUCTURE);
    expect(sample.sourceKind).toBe(2);
    expect(sample.b).toBeCloseTo(200, 4);
  });

  it("counts not-found triangles in structureWithoutPlacement, absent cells in samplesWithoutOverlay, and pending cells", () => {
    const payload = makeCellPayload(FRAME.worldX + 1, FRAME.worldY + 1, [
      { minX: 10, minY: 10, maxX: 30, maxY: 30, zEngine: 20, b: 20, sourceKind: SOURCE_KIND_NOT_FOUND },
    ]);
    const grid = buildCellGrid(payload);

    const pNotFound = cellLocalToClient(1, 1, 20, 20, 30);
    const pAbsent = cellLocalToClient(2, 1, 20, 20, 30);
    const pPending = cellLocalToClient(3, 1, 20, 20, 30);

    const plan = buildRoutePlan(
      {
        legs: [
          {
            mode: "portal",
            geometry: "points",
            pieces: [
              { mapId: FRAME.mapId, points: new Float64Array(pNotFound) },
              { mapId: FRAME.mapId, points: new Float64Array(pAbsent) },
              { mapId: FRAME.mapId, points: new Float64Array(pPending) },
            ],
            highlightRanges: [],
          },
        ],
        stops: [],
      },
      FRAMES,
    );

    const stats = classifyRoutePlan(plan, (_mapId, wx) => {
      if (wx === FRAME.worldX + 1) {
        return grid;
      }
      if (wx === FRAME.worldX + 2) {
        return null;
      }
      return undefined;
    });

    expect(stats.structureSamples).toBe(1);
    expect(stats.structureWithoutPlacement).toBe(1);
    expect(stats.samplesWithoutOverlay).toBe(1);
    expect(stats.pending).toBe(1);

    expect(readClassFields(plan, 0).sourceKind).toBe(SOURCE_KIND_NOT_FOUND);
    expect(readClassFields(plan, 1).kind).toBe(SAMPLE_KIND_TERRAIN);
    expect(readClassFields(plan, 2).kind).toBe(SAMPLE_KIND_TERRAIN);
  });

  it("leaves air samples untouched and keeps stub requested points with z === null as terrain", () => {
    const payload = makeCellPayload(FRAME.worldX + 1, FRAME.worldY + 1, [
      { minX: 0, minY: 0, maxX: 100, maxY: 100, zEngine: 20, b: 55, sourceKind: 1 },
    ]);
    const grid = buildCellGrid(payload);
    const pA = cellLocalToClient(1, 1, 10, 10, 30);
    const pB = cellLocalToClient(1, 1, 20, 10, 30);

    const plan = buildRoutePlan(
      {
        legs: [
          {
            mode: "flight",
            geometry: "path",
            pieces: [{ mapId: FRAME.mapId, points: new Float64Array([...pA, ...pB]) }],
            highlightRanges: [],
          },
        ],
        stops: [
          {
            mapId: FRAME.mapId,
            requested: { x: pA[0], y: pA[1], z: null },
            snapped: { x: pB[0], y: pB[1], z: pB[2] },
            stub: true,
          },
        ],
      },
      FRAMES,
    );
    classifyRoutePlan(plan, () => grid);

    // First two samples belong to the flight leg: remain air.
    expect(readClassFields(plan, 0).kind).toBe(SAMPLE_KIND_AIR);
    expect(readClassFields(plan, 1).kind).toBe(SAMPLE_KIND_AIR);

    // Stop requested sample (skipClassify === 1) stays terrain even though a WMO covers its XY/Z.
    const skipIdx = plan.sampleSkipClassify.indexOf(1);
    expect(skipIdx).toBeGreaterThanOrEqual(0);
    expect(readClassFields(plan, skipIdx).kind).toBe(SAMPLE_KIND_TERRAIN);
  });
});

describe("RouteWalkCache", () => {
  it("never evicts an in-flight cell when 48 other cells arrive", () => {
    const cache = new RouteWalkCache(ROUTE_WALK_CACHE_CELLS);
    const dummyGrid = buildCellGrid(makeCellPayload(4, 4, []));

    cache.begin("9001:4:4");
    expect(cache.isInFlight("9001:4:4")).toBe(true);
    expect(cache.get("9001:4:4")).toBeUndefined();

    for (let i = 1; i <= ROUTE_WALK_CACHE_CELLS; i += 1) {
      const key = `9001:${i}:0`;
      cache.begin(key);
      cache.put(key, dummyGrid);
    }

    // The in-flight key must still be tracked, while the oldest idle key ("9001:1:0") was evicted.
    expect(cache.isInFlight("9001:4:4")).toBe(true);
    expect(cache.get("9001:1:0")).toBeUndefined();
    expect(cache.get(`9001:${ROUTE_WALK_CACHE_CELLS}:0`)).toBe(dummyGrid);
    expect(cache.size).toBe(ROUTE_WALK_CACHE_CELLS);

    cache.put("9001:4:4", dummyGrid);
    expect(cache.isInFlight("9001:4:4")).toBe(false);
    expect(cache.get("9001:4:4")).toBe(dummyGrid);
  });

  it("supports fail, abort and LRU recency updates on get", () => {
    const cache = new RouteWalkCache(2);
    const gridA = buildCellGrid(makeCellPayload(4, 4, []));
    const gridC = buildCellGrid(makeCellPayload(6, 4, []));

    cache.put("a", gridA);
    cache.fail("b");
    expect(cache.get("b")).toBeNull();
    // Touching "a" makes "b" the LRU entry.
    expect(cache.get("a")).toBe(gridA);
    cache.put("c", gridC);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(gridA);
    expect(cache.get("c")).toBe(gridC);

    cache.begin("d");
    expect(cache.isInFlight("d")).toBe(true);
    cache.abort("d");
    expect(cache.isInFlight("d")).toBe(false);
    expect(cache.get("d")).toBeUndefined();
  });

  it("rejects non-positive or non-integer capacity", () => {
    expect(() => new RouteWalkCache(0)).toThrow(RangeError);
    expect(() => new RouteWalkCache(-3)).toThrow(RangeError);
    expect(() => new RouteWalkCache(2.5)).toThrow(RangeError);
  });
});
