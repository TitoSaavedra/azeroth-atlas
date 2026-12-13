import { describe, expect, it } from "vitest";
import * as engine from "./index.js";
import * as clientFrame from "./tiles/client-frame.js";
import * as displayHeight from "./tiles/display-height.js";

describe("package entry client-frame surface", () => {
  it("exports the client-frame names", () => {
    expect(engine.TILE_YD).toBeTypeOf("number");
    expect(engine.HALF_MAP_YD).toBeTypeOf("number");
    expect(engine.MapFrameTable).toBeTypeOf("function");
    expect(engine.FrameError).toBeTypeOf("function");
    expect(engine.clientToEnginePlane).toBeTypeOf("function");
    expect(engine.clientZToEngineZ).toBeTypeOf("function");
    expect(engine.enginePlaneToClient).toBeTypeOf("function");
    expect(engine.adtOffsetToEnginePlane).toBeTypeOf("function");
  });

  it("exports the client-frame types", () => {
    const frame: engine.MapFrame = {
      mapId: 1,
      worldX: 0,
      worldY: 0,
      footprint: { minX: 0, maxX: 0, minY: 0, maxY: 0 },
      displayBaselineZ: 0,
    };
    const point: engine.ClientPoint = { mapId: 1, x: 0, y: 0, z: 0 };
    const plane: engine.EnginePlanePoint = { x: 0, y: 0 };
    expect([frame.mapId, point.mapId, plane.x]).toEqual([1, 1, 0]);
  });

  it("exports the original functions, not look-alikes", () => {
    expect(engine.clientToEnginePlane).toBe(clientFrame.clientToEnginePlane);
    expect(engine.clientZToEngineZ).toBe(clientFrame.clientZToEngineZ);
    expect(engine.enginePlaneToClient).toBe(clientFrame.enginePlaneToClient);
    expect(engine.adtOffsetToEnginePlane).toBe(clientFrame.adtOffsetToEnginePlane);
    expect(engine.MapFrameTable).toBe(clientFrame.MapFrameTable);
    expect(engine.FrameError).toBe(clientFrame.FrameError);
    expect(engine.TILE_YD).toBe(clientFrame.TILE_YD);
    expect(engine.HALF_MAP_YD).toBe(clientFrame.HALF_MAP_YD);
  });

  it("keeps the display-height helpers internal", () => {
    const internalNames = Object.keys(displayHeight);
    expect(internalNames.length).toBeGreaterThan(0);
    for (const name of internalNames) {
      expect(name in engine, name).toBe(false);
    }
  });
});
