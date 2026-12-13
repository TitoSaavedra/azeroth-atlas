import { describe, expect, it } from "vitest";
import * as grid from "../../tiles/terrain-grid.js";
import * as planner from "./planner.js";

describe("terrain planner re-exports of the moved grid code", () => {
  it("still exports every value that moved to tiles/terrain-grid.ts, as the same binding", () => {
    const movedValues = [
      "DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS",
      "DEM_TILE_TEXELS",
      "FLAT_PITCH_EPSILON_DEG",
      "GRID_QUADS",
      "SKIRT_DEPTH_YARDS",
      "TERRAIN_EXAGGERATION",
      "TERRAIN_LOD_QUADS",
      "buildTerrainLodPack",
      "buildTerrainMesh",
      "effectiveTerrainHeightRange",
    ] as const;
    for (const name of movedValues) {
      expect(planner[name]).toBeDefined();
      expect(planner[name]).toBe(grid[name]);
    }
  });

  it("keeps the values the planner still owns", () => {
    expect(planner.DEM_SLOT_BYTES).toBe(grid.DEM_TILE_TEXELS * grid.DEM_TILE_TEXELS * 4);
    expect(planner.selectTerrainLod(1000, true)).toBe(0);
    expect(planner.selectTerrainLod(1000, false)).toBe(2);
  });

  it("builds the same 3-LOD pack through the planner and through the grid module", () => {
    const pack = planner.buildTerrainLodPack();
    expect(pack.lods.map((slice) => slice.quads)).toEqual([...grid.TERRAIN_LOD_QUADS]);
    expect(pack.totalVertices).toBe(pack.lods.reduce((sum, slice) => sum + slice.vertexCount, 0));
  });
});
