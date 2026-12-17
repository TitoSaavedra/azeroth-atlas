import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseWwlk, type WwlkTile } from "../formats/wwlk.js";
import { FrameError, adtOffsetToEnginePlane, clientZToEngineZ, type MapFrame } from "./client-frame.js";
import { bakedStructureHeight } from "./display-height.js";
import { buildWalkCell } from "./walk-cell.js";

const FIXTURE_DIR = fileURLToPath(new URL("../../../../crates/bakers/tests/fixtures/wwlk/", import.meta.url));
const fixtureBytes = new Uint8Array(readFileSync(`${FIXTURE_DIR}synthetic-v1.wwlk`));
const fixtureHeader = (
  JSON.parse(readFileSync(`${FIXTURE_DIR}synthetic-v1.json`, "utf8")) as { header: Record<string, number> }
).header;

const tile = parseWwlk(fixtureBytes, {
  mapId: fixtureHeader["mapId"] as number,
  ax: fixtureHeader["ax"] as number,
  ay: fixtureHeader["ay"] as number,
  wx: fixtureHeader["wx"] as number,
  wy: fixtureHeader["wy"] as number,
});

/**
 * Builds a frame from the fixture header: `worldX = wx - ax`, a footprint holding the ADT.
 *
 * @param baseline - Display baseline.
 * @returns The frame.
 */
function fixtureFrame(baseline: number): MapFrame {
  return {
    mapId: tile.header.mapId,
    worldX: tile.header.wx - tile.header.ax,
    worldY: tile.header.wy - tile.header.ay,
    footprint: { minX: 30, maxX: 34, minY: 30, maxY: 34 },
    displayBaselineZ: baseline,
  };
}

const KINDS = ["wmo", "doodad", "m2"] as const;

describe.each([0, 200])("buildWalkCell on the decoded fixture, baseline %i", (baseline) => {
  const frame = fixtureFrame(baseline);
  const payload = buildWalkCell(tile, frame, false);
  const northWest = adtOffsetToEnginePlane(frame, tile.header.ax, tile.header.ay, 0, 0);

  it("places every corner at the cell-relative engine plane point, with B per source kind", () => {
    const { positions, indices, sourceKinds } = payload.surface;
    for (let t = 0; t < tile.areas.length; t += 1) {
      const source = tile.sources[t] as number;
      for (let corner = 0; corner < 3; corner += 1) {
        const original = tile.indices[t * 3 + corner] as number;
        const out = payload.surface.indices[t * 3 + corner] as number;
        const south = tile.vertices[original * 3] as number;
        const east = tile.vertices[original * 3 + 1] as number;
        const z = tile.vertices[original * 3 + 2] as number;
        const plane = adtOffsetToEnginePlane(frame, tile.header.ax, tile.header.ay, south, east);
        expect(positions[out * 4]).toBeCloseTo(plane.x - northWest.x, 3);
        expect(positions[out * 4 + 1]).toBeCloseTo(plane.y - northWest.y, 3);
        const zEngine = clientZToEngineZ(frame, z);
        expect(positions[out * 4 + 3]).toBeCloseTo(zEngine, 3);
        if (source === 0xffff_ffff) {
          expect(positions[out * 4 + 2]).toBeCloseTo(zEngine, 3);
          expect(sourceKinds[t]).toBe(0);
        } else {
          const row = tile.sourceRows[source];
          expect(row).toBeDefined();
          const kind = KINDS[(row?.kind ?? 1) - 1] as (typeof KINDS)[number];
          const b = bakedStructureHeight(
            z,
            {
              kind,
              positionZ: row?.positionZ ?? 0,
              boundsMaxZ: row?.boundsMaxZ ?? Number.NaN,
              extentYd: row?.extentYd ?? Number.NaN,
            },
            baseline,
          );
          expect(positions[out * 4 + 2]).toBeCloseTo(b, 3);
          expect(sourceKinds[t]).toBe(row?.kind);
        }
      }
    }
    expect(indices.length).toBe(tile.indices.length);
  });

  it("covers wmo, doodad and m2 kinds and copies the triangle classes", () => {
    expect(new Set(payload.surface.sourceKinds)).toEqual(new Set([0, 1, 2, 3]));
    expect(Array.from(payload.surface.classes)).toEqual(Array.from(tile.areas));
    expect(payload.withoutPlacement).toBe(0);
  });

  it("converts the link ends like the surface", () => {
    const link = tile.links[0];
    expect(link).toBeDefined();
    const a = adtOffsetToEnginePlane(frame, tile.header.ax, tile.header.ay, link?.a[0] ?? 0, link?.a[1] ?? 0);
    const b = adtOffsetToEnginePlane(frame, tile.header.ax, tile.header.ay, link?.b[0] ?? 0, link?.b[1] ?? 0);
    expect(payload.links[0]).toBeCloseTo(a.x - northWest.x, 3);
    expect(payload.links[1]).toBeCloseTo(a.y - northWest.y, 3);
    expect(payload.links[2]).toBeCloseTo(clientZToEngineZ(frame, link?.a[2] ?? 0), 3);
    expect(payload.links[3]).toBeCloseTo(b.x - northWest.x, 3);
    expect(payload.links[4]).toBeCloseTo(b.y - northWest.y, 3);
    expect(payload.links[5]).toBeCloseTo(clientZToEngineZ(frame, link?.b[2] ?? 0), 3);
    expect(payload.linkIds[0]).toBe(link?.linkId);
    expect(payload.linkBidirectional[0]).toBe(link?.bidirectional ? 1 : 0);
  });

  it("reports bMin and bMax over the surface B values", () => {
    const bs: number[] = [];
    for (let v = 0; v < payload.surface.positions.length; v += 4) {
      bs.push(payload.surface.positions[v + 2] as number);
    }
    expect(payload.bMin).toBe(Math.min(...bs));
    expect(payload.bMax).toBe(Math.max(...bs));
  });

  it("keeps the raster unless structuresOnly", () => {
    expect(payload.raster).toBe(tile.raster);
    expect(buildWalkCell(tile, frame, true).raster).toBeNull();
    expect(payload.mapId).toBe(tile.header.mapId);
    expect([payload.wx, payload.wy]).toEqual([tile.header.wx, tile.header.wy]);
  });
});

/**
 * A small hand-built tile: four vertices, four triangles.
 *
 * @param sources - Source value per triangle.
 * @returns The tile.
 */
function handTile(sources: number[]): WwlkTile {
  return {
    header: {
      mapId: 9001,
      ax: 1,
      ay: 2,
      wx: 5,
      wy: 6,
      surfaceBiasYd: 0,
      zMin: 0,
      zMax: 10,
      wnavSha8: new Uint8Array(8),
    },
    raster: new Uint8Array(0),
    // south, east, z
    vertices: new Float32Array([0, 0, 1, 0, 10, 8, 10, 0, 9, 10, 10, 4]),
    indices: new Uint32Array([0, 1, 2, 1, 2, 3, 0, 1, 3, 0, 2, 3].slice(0, sources.length * 3)),
    areas: new Uint8Array(sources.length).fill(8),
    sources: new Uint32Array(sources),
    links: [],
    sourceRows: [
      { kind: 3, group: 0, uniqueId: 1, fileId: 1, positionZ: 5, boundsMaxZ: Number.NaN, extentYd: Number.NaN },
      { kind: 3, group: 0, uniqueId: 2, fileId: 2, positionZ: 2, boundsMaxZ: Number.NaN, extentYd: Number.NaN },
    ],
  };
}

const handFrame: MapFrame = {
  mapId: 9001,
  worldX: 4,
  worldY: 4,
  footprint: { minX: 0, maxX: 3, minY: 0, maxY: 3 },
  displayBaselineZ: 0,
};

describe("buildWalkCell on hand-built tiles", () => {
  it("splits a vertex shared by triangles of two source rows", () => {
    const payload = buildWalkCell(handTile([0, 1]), handFrame, true);
    // Triangle 0 uses vertices 0,1,2 and triangle 1 uses 1,2,3: vertices 1 and 2 appear under both rows.
    expect(payload.surface.positions.length / 4).toBe(6);
    const [i0, i1, i2, j0, j1, j2] = Array.from(payload.surface.indices);
    expect(new Set([i0, i1, i2, j0, j1, j2]).size).toBe(6);
    const bOf = (index: number | undefined): number => payload.surface.positions[(index ?? 0) * 4 + 2] as number;
    const zEngine = (index: number | undefined): number => payload.surface.positions[(index ?? 0) * 4 + 3] as number;
    expect(zEngine(i1)).toBe(zEngine(j0));
    expect(bOf(i1)).not.toBe(bOf(j0));
  });

  it("maps row kinds 1, 2 and 3 to wmo, doodad and m2 with fixed B values", () => {
    const base = handTile([0, 1, 2]);
    const row = { group: 0, uniqueId: 1, fileId: 1, positionZ: 0, boundsMaxZ: 5, extentYd: 300 };
    const tile3 = {
      ...base,
      indices: new Uint32Array([0, 1, 2, 0, 1, 2, 0, 1, 2]),
      areas: new Uint8Array(3).fill(8),
      sources: new Uint32Array([0, 1, 2]),
      sourceRows: [
        { ...row, kind: 1 },
        { ...row, kind: 2 },
        { ...row, kind: 3 },
      ],
    } as WwlkTile;
    const payload = buildWalkCell(tile3, handFrame, true);
    const bOfTriangle = (triangle: number): number => {
      const index = payload.surface.indices[triangle * 3] as number;
      return payload.surface.positions[index * 4 + 2] as number;
    };
    // Vertex 0 has z = 1 at baseline 0. A wmo or doodad of 300 yd is mega (B = z); an m2 never is (B = z / 0.55).
    expect(bOfTriangle(0)).toBeCloseTo(1, 3);
    expect(bOfTriangle(1)).toBeCloseTo(1, 3);
    expect(bOfTriangle(2)).toBeCloseTo(1 / 0.55, 3);
  });

  it("rejects a wmo row without extent but accepts a doodad row without it", () => {
    const row = { group: 0, uniqueId: 1, fileId: 1, positionZ: 0, boundsMaxZ: Number.NaN, extentYd: Number.NaN };
    const withKind = (kind: number): WwlkTile => ({ ...handTile([0]), sourceRows: [{ ...row, kind }] }) as WwlkTile;
    expect(() => buildWalkCell(withKind(1), handFrame, true)).toThrow(RangeError);
    expect(() => buildWalkCell(withKind(2), handFrame, true)).not.toThrow();
  });

  it("reuses a vertex shared by two triangles of the same source row", () => {
    const payload = buildWalkCell(handTile([0, 0]), handFrame, true);
    expect(payload.surface.positions.length / 4).toBe(4);
  });

  it("gives a triangle with source 0xFFFFFFFF B = zEngine, kind 0 and no withoutPlacement", () => {
    const payload = buildWalkCell(handTile([0xffff_ffff]), handFrame, true);
    expect(Array.from(payload.surface.sourceKinds)).toEqual([0]);
    expect(payload.withoutPlacement).toBe(0);
    for (let v = 0; v < 3; v += 1) {
      expect(payload.surface.positions[v * 4 + 2]).toBe(payload.surface.positions[v * 4 + 3]);
    }
  });

  it("counts only 0xFFFFFFFE triangles in withoutPlacement and gives them kind 4", () => {
    const payload = buildWalkCell(handTile([0xffff_fffe, 0xffff_ffff, 0, 0xffff_fffe]), handFrame, true);
    expect(Array.from(payload.surface.sourceKinds)).toEqual([4, 0, 3, 4]);
    expect(payload.withoutPlacement).toBe(2);
    for (let v = 0; v < 3; v += 1) {
      expect(payload.surface.positions[v * 4 + 2]).toBe(payload.surface.positions[v * 4 + 3]);
    }
  });

  it("gives bMin and bMax 0 with no surface", () => {
    const payload = buildWalkCell(handTile([]), handFrame, true);
    expect([payload.bMin, payload.bMax]).toEqual([0, 0]);
    expect(payload.surface.positions).toHaveLength(0);
  });

  it("rejects a frame of another map", () => {
    expect(() => buildWalkCell(handTile([0]), { ...handFrame, mapId: 1 }, true)).toThrow(RangeError);
  });

  // The tile's ADT is (1, 2); each footprint excludes it on one side only.
  it.each([
    ["west", { minX: 2, maxX: 3, minY: 0, maxY: 3 }],
    ["east", { minX: 0, maxX: 0, minY: 0, maxY: 3 }],
    ["north", { minX: 0, maxX: 3, minY: 3, maxY: 4 }],
    ["south", { minX: 0, maxX: 3, minY: 0, maxY: 1 }],
  ])("rejects a tile whose ADT is outside the frame footprint on the %s side", (_side, footprint) => {
    const frame = { ...handFrame, footprint };
    expect(() => buildWalkCell(handTile([0]), frame, true)).toThrow(FrameError);
  });
});
