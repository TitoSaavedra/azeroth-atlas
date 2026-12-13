import { describe, expect, it } from "vitest";
import buildingsShader from "./buildings/buildings.wgsl?raw";
import iconsShader from "./icons/icons.wgsl?raw";
import terrainShader from "./terrain/terrain.wgsl?raw";

describe("pick shaders (text checks; WGSL is not compiled in unit tests)", () => {
  it.each([
    ["terrain.wgsl", terrainShader],
    ["buildings.wgsl", buildingsShader],
    ["icons.wgsl", iconsShader],
  ])("%s defines fs_pick and fs_pick_depth writing the fragment depth", (_name, source) => {
    expect(source).toMatch(/fn\s+fs_pick\s*\(/);
    expect(source).toMatch(/fn\s+fs_pick_depth\s*\(/);
    expect(source).toMatch(/@location\(1\)\s*depth\s*:\s*f32/);
    expect(source).toMatch(/input\.position\.z/);
  });
});
