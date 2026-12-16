import { describe, expect, it } from "vitest";
import {
  DRAPE_DEPTH_MODE,
  PICK_DEPTH_SOURCE,
  drapeDepthState,
  pickColorTargets,
  pickFragmentEntryPoint,
} from "./overlay-variants.js";

describe("tiles/overlay-variants", () => {
  it("lists only the id target for the depth-copy variant", () => {
    expect(pickColorTargets("depth-copy")).toEqual([{ format: "r32uint" }]);
    expect(pickFragmentEntryPoint("depth-copy")).toBe("fs_pick");
  });

  it("lists the id and the float depth targets for the r32float variant", () => {
    expect(pickColorTargets("r32float")).toEqual([{ format: "r32uint" }, { format: "r32float" }]);
    expect(pickFragmentEntryPoint("r32float")).toBe("fs_pick_depth");
  });

  it("follows the settings constant when no source is given", () => {
    expect(pickColorTargets()).toEqual(pickColorTargets(PICK_DEPTH_SOURCE));
    expect(pickFragmentEntryPoint()).toBe(pickFragmentEntryPoint(PICK_DEPTH_SOURCE));
  });

  it("returns a fresh array on each call", () => {
    const first = pickColorTargets("r32float");
    first.pop();
    expect(pickColorTargets("r32float")).toHaveLength(2);
  });

  it("returns equal depth compare with zero lift for the equal drape mode", () => {
    expect(drapeDepthState("equal")).toEqual({
      depthCompare: "equal",
      depthWriteEnabled: false,
      liftYd: 0,
    });
  });

  it("returns greater-equal depth compare with 0.02 yd lift for the lift drape mode", () => {
    expect(drapeDepthState("lift")).toEqual({
      depthCompare: "greater-equal",
      depthWriteEnabled: false,
      liftYd: 0.02,
    });
  });

  it("defaults drapeDepthState to DRAPE_DEPTH_MODE", () => {
    expect(DRAPE_DEPTH_MODE).toBe("equal");
    expect(drapeDepthState()).toEqual(drapeDepthState(DRAPE_DEPTH_MODE));
  });
});
