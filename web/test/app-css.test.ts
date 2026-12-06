import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Guard the map control skin. MapLibre injects its own stylesheet after `app.css`, so an unscoped
 * `.maplibregl-ctrl-group { background: ... }` loses the cascade and the navigation control turns white on the dark
 * theme. The rule must stay scoped to `.world-map` (higher specificity) and keep the dark surface token.
 */
describe("map control skin", () => {
  const css = readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  it("scopes the dark control background above MapLibre's default white", () => {
    expect(css).toMatch(/\.world-map\s+\.maplibregl-ctrl-group\s*\{[^}]*background:\s*var\(--surface-2\)/s);
  });

  it("keeps the inverted control icons on the dark surface", () => {
    expect(css).toMatch(/\.world-map\s+\.maplibregl-ctrl-icon\s*\{[^}]*filter:\s*invert\(1\)/s);
  });
});
