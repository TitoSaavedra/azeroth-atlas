import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  DEM_TILE_TEXELS,
  SKIRT_DEPTH_YARDS,
  TERRAIN_EXAGGERATION,
  TERRAIN_LOD_QUADS,
  buildTerrainMesh,
} from "./terrain-grid.js";
import {
  displayedTerrainZ,
  nearestDemSampler,
  terrainVertexZ,
  type DemHeightSampler,
  type TerrainTileRecordView,
} from "./terrain-surface.js";

/** Tolerance of the mirror against the mesh interpolation, in yards. */
const TOLERANCE_YARDS = 1e-9;

/** Vertical scale of a full-tilt view. */
const FULL_SCALE = TERRAIN_EXAGGERATION;

/** Edge length of a tile in the synthetic records, in yards. */
const TILE_SIZE_YARDS = 533.3333333333334;

/**
 * Seeded generator (mulberry32) so every run sees the same synthetic data.
 *
 * @param seed - Any 32-bit integer.
 * @returns A function that returns the next number in `[0, 1)`.
 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Builds a synthetic 512 x 512 DEM that holds normal texels next to clamped sea-level texels (0), a block of hole
 * texels (0) and scattered single hole texels.
 *
 * @param seed - Seed of the generator.
 * @returns Heights in yards, row by row.
 */
function syntheticDem(seed: number): Float32Array {
  const random = seededRandom(seed);
  const heights = new Float32Array(DEM_TILE_TEXELS * DEM_TILE_TEXELS);
  for (let index = 0; index < heights.length; index += 1) {
    heights[index] = Math.round((-50 + random() * 1500) * 10) / 10;
  }
  for (let row = 0; row < DEM_TILE_TEXELS; row += 1) {
    // Clamped band: the left 64 columns are sea level.
    for (let column = 0; column < 64; column += 1) {
      heights[row * DEM_TILE_TEXELS + column] = 0;
    }
  }
  // A 40 x 40 block of hole texels in the middle.
  for (let row = 200; row < 240; row += 1) {
    for (let column = 200; column < 240; column += 1) {
      heights[row * DEM_TILE_TEXELS + column] = 0;
    }
  }
  for (let count = 0; count < 2000; count += 1) {
    heights[Math.floor(random() * heights.length)] = 0;
  }
  return heights;
}

/**
 * Builds a tile record.
 *
 * @param quads - Quads per tile side.
 * @param overrides - Fields to replace.
 * @returns The record.
 */
function record(quads: number, overrides: Partial<TerrainTileRecordView> = {}): TerrainTileRecordView {
  return {
    rectX: -1234.5,
    rectY: 987.25,
    size: TILE_SIZE_YARDS,
    quads,
    demU: 0,
    demV: 0,
    demScale: 1,
    demLayer: 0,
    imgU: 0,
    imgV: 0,
    imgScale: 1,
    imgLayer: -1,
    ...overrides,
  };
}

/** The two record shapes under test: a full tile and a stand-in that reads a half-size window of a coarser DEM tile. */
const RECORD_SHAPES: readonly { readonly name: string; readonly overrides: Partial<TerrainTileRecordView> }[] = [
  { name: "full tile", overrides: {} },
  { name: "0.5 uv scale stand-in", overrides: { demU: 0.5, demV: 0.25, demScale: 0.5 } },
];

/**
 * Evaluates the drawn surface the way the GPU rasterizer does: finds the triangle of `buildTerrainMesh` that holds the
 * point and interpolates its three vertex heights barycentrically.
 *
 * @param localX - Point X across the tile in `0..1`.
 * @param localY - Point Y across the tile in `0..1`.
 * @param tile - The record.
 * @param scale - Vertical scale.
 * @param sample - DEM sampler.
 * @returns The interpolated height in yards.
 * @throws {Error} When no top-surface triangle holds the point.
 */
function meshHeightAt(
  localX: number,
  localY: number,
  tile: TerrainTileRecordView,
  scale: number,
  sample: DemHeightSampler,
): number {
  const mesh = buildTerrainMesh(tile.quads);
  const topIndexCount = 6 * tile.quads * tile.quads;
  const heightOf = (vertexIndex: number): number =>
    terrainVertexZ(
      [mesh.vertices[vertexIndex * 3] ?? 0, mesh.vertices[vertexIndex * 3 + 1] ?? 0, 0],
      tile,
      scale,
      SKIRT_DEPTH_YARDS,
      sample,
    );
  for (let at = 0; at < topIndexCount; at += 3) {
    const i0 = mesh.indices[at] ?? 0;
    const i1 = mesh.indices[at + 1] ?? 0;
    const i2 = mesh.indices[at + 2] ?? 0;
    const x0 = mesh.vertices[i0 * 3] ?? 0;
    const y0 = mesh.vertices[i0 * 3 + 1] ?? 0;
    const x1 = mesh.vertices[i1 * 3] ?? 0;
    const y1 = mesh.vertices[i1 * 3 + 1] ?? 0;
    const x2 = mesh.vertices[i2 * 3] ?? 0;
    const y2 = mesh.vertices[i2 * 3 + 1] ?? 0;
    const determinant = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    const w0 = ((y1 - y2) * (localX - x2) + (x2 - x1) * (localY - y2)) / determinant;
    const w1 = ((y2 - y0) * (localX - x2) + (x0 - x2) * (localY - y2)) / determinant;
    const w2 = 1 - w0 - w1;
    const holdsPoint = w0 >= -1e-9 && w1 >= -1e-9 && w2 >= -1e-9;
    if (holdsPoint) {
      return w0 * heightOf(i0) + w1 * heightOf(i1) + w2 * heightOf(i2);
    }
  }
  throw new Error(`no triangle holds ${String(localX)}, ${String(localY)}`);
}

/**
 * Compares the mirror with the mesh at one point.
 *
 * @param localX - Point X across the tile in `0..1`.
 * @param localY - Point Y across the tile in `0..1`.
 * @param tile - The record.
 * @param sample - DEM sampler.
 */
function expectMirrorMatchesMesh(
  localX: number,
  localY: number,
  tile: TerrainTileRecordView,
  sample: DemHeightSampler,
): void {
  const x = tile.rectX + localX * tile.size;
  const y = tile.rectY + localY * tile.size;
  const displayed = displayedTerrainZ(x, y, tile, FULL_SCALE, sample);
  const drawn = meshHeightAt(localX, localY, tile, FULL_SCALE, sample);
  expect(Math.abs(displayed - drawn)).toBeLessThanOrEqual(TOLERANCE_YARDS);
}

describe("displayedTerrainZ against the buildTerrainMesh triangles", () => {
  const dem = syntheticDem(20260101);
  const sample = nearestDemSampler(dem, DEM_TILE_TEXELS);

  for (const quads of TERRAIN_LOD_QUADS) {
    for (const shape of RECORD_SHAPES) {
      const tile = record(quads, shape.overrides);
      const label = `${String(quads)} quads, ${shape.name}`;

      it(`matches at random points (${label})`, () => {
        const random = seededRandom(quads * 7919 + shape.name.length);
        for (let count = 0; count < 150; count += 1) {
          expectMirrorMatchesMesh(random(), random(), tile, sample);
        }
      });

      it(`matches at every grid vertex (${label})`, () => {
        for (let row = 0; row <= quads; row += 1) {
          for (let column = 0; column <= quads; column += 1) {
            expectMirrorMatchesMesh(column / quads, row / quads, tile, sample);
          }
        }
      });

      it(`matches on cell diagonals and cell edges (${label})`, () => {
        const random = seededRandom(quads * 104729 + shape.name.length);
        for (let count = 0; count < 60; count += 1) {
          const column = Math.floor(random() * quads);
          const row = Math.floor(random() * quads);
          const along = random();
          // Point on the b-c diagonal: from (column + 1, row) to (column, row + 1).
          expectMirrorMatchesMesh((column + 1 - along) / quads, (row + along) / quads, tile, sample);
          // Point on the west edge and on the south edge of the cell.
          expectMirrorMatchesMesh(column / quads, (row + along) / quads, tile, sample);
          expectMirrorMatchesMesh((column + along) / quads, (row + 1) / quads, tile, sample);
        }
      });

      it(`matches on the tile edge and clamps outside it (${label})`, () => {
        for (const [localX, localY] of [
          [0, 0],
          [1, 0],
          [0, 1],
          [1, 1],
          [0.5, 1],
          [1, 0.5],
        ] as const) {
          expectMirrorMatchesMesh(localX, localY, tile, sample);
        }
        const west = displayedTerrainZ(tile.rectX - 500, tile.rectY + 100, tile, FULL_SCALE, sample);
        const westEdge = displayedTerrainZ(tile.rectX, tile.rectY + 100, tile, FULL_SCALE, sample);
        expect(west).toBe(westEdge);
        const farCorner = displayedTerrainZ(tile.rectX + 1e6, tile.rectY + 1e6, tile, FULL_SCALE, sample);
        expect(farCorner).toBeCloseTo(meshHeightAt(1, 1, tile, FULL_SCALE, sample), 9);
      });
    }
  }
});

describe("displayedTerrainZ where the DEM is clamped or has holes", () => {
  const dem = syntheticDem(20260101);
  const sample = nearestDemSampler(dem, DEM_TILE_TEXELS);
  const tile = record(32);

  it("is flat sea level over a cell whose four corner texels are clamped", () => {
    // Texel columns 0..63 are 0; local x in 0..0.1 stays inside them at any row.
    for (const localY of [0.05, 0.3, 0.77]) {
      const z = displayedTerrainZ(
        tile.rectX + 0.05 * tile.size,
        tile.rectY + localY * tile.size,
        tile,
        FULL_SCALE,
        sample,
      );
      expect(z).toBe(0);
    }
  });

  it("is flat over a hole block and rises on its rim, equal to the mesh interpolation", () => {
    // The hole block spans texels 200..239, that is uv 0.390625..0.466796875; its middle is flat at 0.
    const middle = displayedTerrainZ(
      tile.rectX + 0.43 * tile.size,
      tile.rectY + 0.43 * tile.size,
      tile,
      FULL_SCALE,
      sample,
    );
    expect(middle).toBe(0);
    for (let step = 0; step <= 40; step += 1) {
      const localX = 0.36 + (step / 40) * 0.14;
      expectMirrorMatchesMesh(localX, 0.43, tile, sample);
    }
  });

  it("interpolates between a zero corner and normal corners in a mixed cell", () => {
    const heights = new Float32Array(DEM_TILE_TEXELS * DEM_TILE_TEXELS).fill(100);
    // Corner a of cell (4, 4) at 32 quads reads texel (64, 64); make only that corner a hole.
    heights[64 * DEM_TILE_TEXELS + 64] = 0;
    const mixed = nearestDemSampler(heights, DEM_TILE_TEXELS);
    const centerOfCell = displayedTerrainZ(
      tile.rectX + (4.25 / 32) * tile.size,
      tile.rectY + (4.25 / 32) * tile.size,
      tile,
      FULL_SCALE,
      mixed,
    );
    // u = v = 0.25: h = ha + 0.25 * (hb - ha) + 0.25 * (hc - ha) with ha = 0, hb = hc = 100 * scale.
    expect(centerOfCell).toBeCloseTo(0.5 * 100 * FULL_SCALE, 9);
    expectMirrorMatchesMesh(4.25 / 32, 4.25 / 32, tile, mixed);
  });
});

describe("flat cases, skirts and layers", () => {
  const tile = record(16, { demLayer: 3 });

  it("passes the record's layer to the sampler and scales its heights", () => {
    const sample = vi.fn((_u: number, _v: number, layer: number) => layer * 100);
    const z = terrainVertexZ([0.5, 0.5, 0], tile, 0.5, SKIRT_DEPTH_YARDS, sample);
    expect(z).toBe(150);
  });

  it("rounds the layer to the nearest integer, ties to even, like WGSL round", () => {
    // The sampler answers 100 yards plus 100 per layer, so the height shows which layer was read.
    const sample: DemHeightSampler = (_u, _v, layer) => 100 + layer * 100;
    const heightFor = (demLayer: number): number =>
      terrainVertexZ([0.5, 0.5, 0], record(16, { demLayer }), 1, SKIRT_DEPTH_YARDS, sample);
    expect(heightFor(2.6)).toBe(400);
    expect(heightFor(2.4)).toBe(300);
    expect(heightFor(2.5)).toBe(300);
    expect(heightFor(3.5)).toBe(500);
    expect(heightFor(-0.5)).toBe(100);
    expect(heightFor(-0.6)).toBe(0);
  });

  it("is 0 for a flat tile (layer -1) without reading the DEM", () => {
    const sample = vi.fn(() => 500);
    const flat = record(16, { demLayer: -1 });
    expect(terrainVertexZ([0.3, 0.7, 0], flat, FULL_SCALE, SKIRT_DEPTH_YARDS, sample)).toBe(0);
    expect(displayedTerrainZ(flat.rectX + 10, flat.rectY + 10, flat, FULL_SCALE, sample)).toBe(0);
    expect(sample).not.toHaveBeenCalled();
  });

  it("is 0 when the scale is below 1e-4 without reading the DEM", () => {
    const sample = vi.fn(() => 500);
    expect(terrainVertexZ([0.3, 0.7, 0], tile, 9e-5, SKIRT_DEPTH_YARDS, sample)).toBe(0);
    expect(displayedTerrainZ(tile.rectX + 10, tile.rectY + 10, tile, 0, sample)).toBe(0);
    expect(sample).not.toHaveBeenCalled();
    expect(terrainVertexZ([0.3, 0.7, 0], tile, 1e-4, SKIRT_DEPTH_YARDS, () => 500)).toBeCloseTo(0.05, 12);
  });

  it("hangs a skirt vertex SKIRT_DEPTH_YARDS below its edge vertex, flat tiles included", () => {
    const sample = nearestDemSampler(syntheticDem(7), DEM_TILE_TEXELS);
    const mesh = buildTerrainMesh(16);
    const gridVertices = 17 * 17;
    let skirtVerticesChecked = 0;
    for (let index = gridVertices; index < mesh.vertexCount; index += 1) {
      const x = mesh.vertices[index * 3] ?? 0;
      const y = mesh.vertices[index * 3 + 1] ?? 0;
      const skirt = mesh.vertices[index * 3 + 2] ?? 0;
      expect(skirt).toBe(1);
      const edgeZ = terrainVertexZ([x, y, 0], tile, FULL_SCALE, SKIRT_DEPTH_YARDS, sample);
      const skirtZ = terrainVertexZ([x, y, skirt], tile, FULL_SCALE, SKIRT_DEPTH_YARDS, sample);
      expect(skirtZ).toBe(edgeZ - SKIRT_DEPTH_YARDS);
      skirtVerticesChecked += 1;
    }
    expect(skirtVerticesChecked).toBe(4 * 17);
    const flat = record(16, { demLayer: -1 });
    expect(terrainVertexZ([0.5, 0.5, 1], flat, FULL_SCALE, SKIRT_DEPTH_YARDS, sample)).toBe(-SKIRT_DEPTH_YARDS);
  });
});

describe("input validation", () => {
  const sample: DemHeightSampler = () => 1;
  const tile = record(32);

  it("displayedTerrainZ throws RangeError for a non-finite position or scale", () => {
    expect(() => displayedTerrainZ(Number.NaN, 0, tile, 1, sample)).toThrow(RangeError);
    expect(() => displayedTerrainZ(0, Number.POSITIVE_INFINITY, tile, 1, sample)).toThrow(RangeError);
    expect(() => displayedTerrainZ(0, 0, tile, Number.NaN, sample)).toThrow(RangeError);
  });

  it("terrainVertexZ throws RangeError for a non-finite grid vertex", () => {
    expect(() => terrainVertexZ([Number.NaN, 0, 0], tile, 1, 128, sample)).toThrow(RangeError);
    expect(() => terrainVertexZ([0, 0, Number.NaN], tile, 1, 128, sample)).toThrow(RangeError);
  });

  it("terrainVertexZ throws RangeError for a non-finite scale or skirt depth", () => {
    expect(() => terrainVertexZ([0, 0, 0], tile, Number.NEGATIVE_INFINITY, 128, sample)).toThrow(RangeError);
    expect(() => terrainVertexZ([0, 0, 0], tile, 1, Number.NaN, sample)).toThrow(RangeError);
  });

  it("throws RangeError for a non-finite float of the record", () => {
    for (const field of ["rectX", "rectY", "size", "quads", "demU", "demV", "demScale", "demLayer", "imgU"] as const) {
      const broken = record(32, { [field]: Number.NaN });
      expect(() => displayedTerrainZ(0, 0, broken, 1, sample)).toThrow(RangeError);
      expect(() => terrainVertexZ([0, 0, 0], broken, 1, 128, sample)).toThrow(RangeError);
    }
  });

  it("throws RangeError for a quad count the mesh does not have and for a size that is not positive", () => {
    for (const quads of [0, 1, 24, 64, 32.5, -8]) {
      expect(() => displayedTerrainZ(0, 0, record(quads), 1, sample)).toThrow(RangeError);
    }
    expect(() => displayedTerrainZ(0, 0, record(32, { size: 0 }), 1, sample)).toThrow(RangeError);
    expect(() => displayedTerrainZ(0, 0, record(32, { size: -5 }), 1, sample)).toThrow(RangeError);
  });

  it("never throws or returns a non-finite height for finite random inputs", () => {
    const random = seededRandom(99);
    const heights = syntheticDem(3);
    const nearest = nearestDemSampler(heights, DEM_TILE_TEXELS);
    for (let count = 0; count < 500; count += 1) {
      const quads = TERRAIN_LOD_QUADS[Math.floor(random() * 3)] ?? 32;
      const randomTile = record(quads, {
        rectX: (random() - 0.5) * 1e5,
        rectY: (random() - 0.5) * 1e5,
        size: 1 + random() * 2000,
        demU: random(),
        demV: random(),
        demScale: random(),
        demLayer: random() < 0.2 ? -1 : 0,
      });
      const z = displayedTerrainZ(
        randomTile.rectX + (random() * 1.6 - 0.3) * randomTile.size,
        randomTile.rectY + (random() * 1.6 - 0.3) * randomTile.size,
        randomTile,
        random() * 0.6,
        nearest,
      );
      expect(Number.isFinite(z)).toBe(true);
    }
  });
});

describe("nearestDemSampler", () => {
  it("reads floor(uv * texels) clamped to the last texel, row by row", () => {
    const heights = new Float32Array([1, 2, 3, 4]);
    const sample = nearestDemSampler(heights, 2);
    expect(sample(0, 0, 0)).toBe(1);
    expect(sample(0.49, 0.49, 0)).toBe(1);
    expect(sample(0.5, 0, 0)).toBe(2);
    expect(sample(0, 0.5, 0)).toBe(3);
    expect(sample(1, 1, 0)).toBe(4);
    expect(sample(7, -3, 0)).toBe(2);
  });

  it("throws RangeError for bad sizes", () => {
    expect(() => nearestDemSampler(new Float32Array(4), 0)).toThrow(RangeError);
    expect(() => nearestDemSampler(new Float32Array(4), 1.5)).toThrow(RangeError);
    expect(() => nearestDemSampler(new Float32Array(5), 2)).toThrow(RangeError);
  });
});

/**
 * Removes whitespace and `.0` suffixes of WGSL float literals so a TypeScript and a WGSL formula compare equal.
 *
 * @param text - Source text.
 * @returns The normalized text.
 */
function normalizeFormula(text: string): string {
  return text.replace(/(\d)\.0(?!\d)/g, "$1").replace(/\s+/g, "");
}

describe("WGSL sources", () => {
  const surfaceWgsl = readFileSync(new URL("./terrain-surface.wgsl", import.meta.url), "utf8");
  const surfaceTs = readFileSync(new URL("./terrain-surface.ts", import.meta.url), "utf8");
  const terrainWgsl = readFileSync(new URL("../layers/terrain/terrain.wgsl", import.meta.url), "utf8");

  it("terrain-surface.wgsl defines the shared record and functions and declares no bindings or entry points", () => {
    expect(surfaceWgsl).toMatch(/struct\s+TerrainTileRecord\s*\{/);
    for (const name of ["height_at", "terrain_vertex_z", "displayed_terrain_z"]) {
      expect(surfaceWgsl).toMatch(new RegExp(`fn\\s+${name}\\s*\\(`));
    }
    expect(surfaceWgsl).not.toMatch(/@group/);
    expect(surfaceWgsl).not.toMatch(/@binding/);
    expect(surfaceWgsl).not.toMatch(/@(vertex|fragment|compute)\b/);
  });

  it("terrain.wgsl keeps the position invariant and no longer defines height_at", () => {
    expect(normalizeFormula(terrainWgsl)).toContain("@builtin(position)@invariantposition:vec4<f32>");
    expect(terrainWgsl).not.toMatch(/fn\s+height_at\s*\(/);
    expect(terrainWgsl).toMatch(/terrain_vertex_z\(/);
  });

  it("the diagonal formulas are the same in the WGSL and in the TypeScript mirror", () => {
    const wgsl = normalizeFormula(surfaceWgsl);
    const ts = normalizeFormula(surfaceTs);
    for (const formula of ["ha+u*(hb-ha)+v*(hc-ha)", "hd+(1-u)*(hc-hd)+(1-v)*(hb-hd)", "if(u+v<=1)"]) {
      expect(wgsl).toContain(formula);
      expect(ts).toContain(formula);
    }
  });
});
