import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  screenLineCapCoverage,
  screenLineCorner,
  screenLineDash,
  screenLineHalfWidthYards,
  type ClipPosition,
} from "./screen-line.js";

const VIEWPORT_200_BY_100: readonly [number, number] = [200, 100];

/**
 * Asserts a clip position equals the expected one component by component.
 *
 * @param actual - Clip position under test.
 * @param expected - Expected clip position.
 */
function expectClose(actual: ClipPosition, expected: ClipPosition): void {
  for (let i = 0; i < 4; i += 1) {
    expect(actual[i]).toBeCloseTo(expected[i] ?? Number.NaN, 6);
  }
}

describe("screenLineHalfWidthYards (width rule 4.5)", () => {
  it("matches hand-computed values at three pitches (P11) and two distances (clip w)", () => {
    // halfWidth = (10 / 2) * 2 * w / (p11 * 1000) = 10 * w / (p11 * 1000)
    expect(screenLineHalfWidthYards(10, 500, 1, 1000)).toBeCloseTo(5, 9);
    expect(screenLineHalfWidthYards(10, 500, 2, 1000)).toBeCloseTo(2.5, 9);
    expect(screenLineHalfWidthYards(10, 500, 4, 1000)).toBeCloseTo(1.25, 9);
    expect(screenLineHalfWidthYards(10, 1000, 2, 1000)).toBeCloseTo(5, 9);
    expect(screenLineHalfWidthYards(10, 250, 2, 1000)).toBeCloseTo(1.25, 9);
  });

  it("rejects non-finite input and non-positive width, p11 or viewport height", () => {
    expect(() => screenLineHalfWidthYards(Number.NaN, 1, 1, 1)).toThrow(RangeError);
    expect(() => screenLineHalfWidthYards(1, Number.POSITIVE_INFINITY, 1, 1)).toThrow(RangeError);
    expect(() => screenLineHalfWidthYards(0, 1, 1, 1)).toThrow(RangeError);
    expect(() => screenLineHalfWidthYards(-3, 1, 1, 1)).toThrow(RangeError);
    expect(() => screenLineHalfWidthYards(1, 1, 0, 1)).toThrow(RangeError);
    expect(() => screenLineHalfWidthYards(1, 1, 1, 0)).toThrow(RangeError);
  });
});

describe("screenLineCorner", () => {
  it("extrudes the corners of a horizontal segment sideways and outward by half the width", () => {
    const p0: ClipPosition = [-0.5, 0, 0.5, 1];
    const p1: ClipPosition = [0.5, 0, 0.5, 1];
    // Half width 5 px, direction (1, 0): offsets of (-5, -5) and (5, 5) px; 100 px per x unit, 50 px per y unit.
    expectClose(screenLineCorner(p0, p1, 0, -1, 10, VIEWPORT_200_BY_100), [-0.55, -0.1, 0.5, 1]);
    expectClose(screenLineCorner(p0, p1, 0, 1, 10, VIEWPORT_200_BY_100), [-0.55, 0.1, 0.5, 1]);
    expectClose(screenLineCorner(p0, p1, 1, -1, 10, VIEWPORT_200_BY_100), [0.55, -0.1, 0.5, 1]);
    expectClose(screenLineCorner(p0, p1, 1, 1, 10, VIEWPORT_200_BY_100), [0.55, 0.1, 0.5, 1]);
  });

  it("scales the offset with w so the width stays constant in pixels", () => {
    const p0: ClipPosition = [-1, 0, 0.5, 2];
    const p1: ClipPosition = [1, 0, 0.5, 2];
    expectClose(screenLineCorner(p0, p1, 1, 1, 10, VIEWPORT_200_BY_100), [1.1, 0.2, 0.5, 2]);
  });

  it("extrudes a diagonal segment perpendicular to its screen direction", () => {
    const p0: ClipPosition = [0, 0, 0.25, 1];
    const p1: ClipPosition = [0.5, 0.5, 0.75, 1];
    const viewport: readonly [number, number] = [100, 100];
    // Direction (sqrt(1/2), sqrt(1/2)), half width 4 px: normal part (-2.828, 2.828) plus cap part (2.828, 2.828).
    const rootTwo = Math.SQRT2;
    expectClose(screenLineCorner(p0, p1, 1, 1, 8, viewport), [0.5, 0.5 + (4 * rootTwo) / 50, 0.75, 1]);
    expectClose(screenLineCorner(p0, p1, 1, -1, 8, viewport), [0.5 + (4 * rootTwo) / 50, 0.5, 0.75, 1]);
    expectClose(screenLineCorner(p0, p1, 0, 1, 8, viewport), [-(4 * rootTwo) / 50, 0, 0.25, 1]);
  });

  it("uses direction (1, 0) for a segment shorter than 1e-6 px", () => {
    const point: ClipPosition = [0.1, 0.2, 0.5, 1];
    expectClose(screenLineCorner(point, point, 1, 1, 10, VIEWPORT_200_BY_100), [0.15, 0.3, 0.5, 1]);
    expectClose(screenLineCorner(point, point, 0, -1, 10, VIEWPORT_200_BY_100), [0.05, 0.1, 0.5, 1]);
  });

  it("keeps a segment with one end behind the camera finite and clipped to the near side", () => {
    const behind: ClipPosition = [0, 0, 0.5, -1];
    const inFront: ClipPosition = [0.2, 0, 0.5, 1];
    for (const end of [0, 1]) {
      for (const side of [-1, 1]) {
        const corner = screenLineCorner(behind, inFront, end, side, 10, VIEWPORT_200_BY_100);
        expect(corner.every((component) => Number.isFinite(component))).toBe(true);
      }
    }
    const clippedEnd = screenLineCorner(behind, inFront, 0, 1, 10, VIEWPORT_200_BY_100);
    expect(clippedEnd[3]).toBeCloseTo(1e-4, 12);
    const keptEnd = screenLineCorner(inFront, behind, 0, 1, 10, VIEWPORT_200_BY_100);
    expect(keptEnd[3]).toBe(1);
  });

  it("culls a segment with both ends behind the camera by returning p0 unchanged", () => {
    const p0: ClipPosition = [0.3, 0.4, 0.5, -1];
    const p1: ClipPosition = [1, 1, 1, 0];
    for (const end of [0, 1]) {
      expect(screenLineCorner(p0, p1, end, 1, 10, VIEWPORT_200_BY_100)).toEqual(p0);
    }
  });

  it("rejects non-finite input, a non-positive width and a non-positive viewport side", () => {
    const p: ClipPosition = [0, 0, 0, 1];
    expect(() => screenLineCorner([Number.NaN, 0, 0, 1], p, 0, 1, 4, VIEWPORT_200_BY_100)).toThrow(RangeError);
    expect(() => screenLineCorner(p, [0, 0, 0, Number.POSITIVE_INFINITY], 0, 1, 4, VIEWPORT_200_BY_100)).toThrow(
      RangeError,
    );
    expect(() => screenLineCorner(p, p, Number.NaN, 1, 4, VIEWPORT_200_BY_100)).toThrow(RangeError);
    expect(() => screenLineCorner(p, p, 0, 1, Number.NaN, VIEWPORT_200_BY_100)).toThrow(RangeError);
    expect(() => screenLineCorner(p, p, 0, 1, 0, VIEWPORT_200_BY_100)).toThrow(RangeError);
    expect(() => screenLineCorner(p, p, 0, 1, -2, VIEWPORT_200_BY_100)).toThrow(RangeError);
    expect(() => screenLineCorner(p, p, 0, 1, 4, [0, 100])).toThrow(RangeError);
    expect(() => screenLineCorner(p, p, 0, 1, 4, [100, -1])).toThrow(RangeError);
    expect(() => screenLineCorner(p, p, 0, 1, 4, [Number.NaN, 100])).toThrow(RangeError);
  });
});

describe("screenLineCapCoverage", () => {
  const length = 100;
  const half = 5;

  it("covers the body, including its edges", () => {
    expect(screenLineCapCoverage([50, 3], length, half)).toBe(1);
    expect(screenLineCapCoverage([50, -5], length, half)).toBe(1);
    expect(screenLineCapCoverage([0, 5], length, half)).toBe(1);
    expect(screenLineCapCoverage([100, 5], length, half)).toBe(1);
  });

  it("leaves out points beside the body", () => {
    expect(screenLineCapCoverage([50, 6], length, half)).toBe(0);
    expect(screenLineCapCoverage([50, -5.01], length, half)).toBe(0);
  });

  it("covers the end discs up to their rim and not beyond", () => {
    expect(screenLineCapCoverage([-5, 0], length, half)).toBe(1);
    expect(screenLineCapCoverage([-3, 4], length, half)).toBe(1);
    expect(screenLineCapCoverage([-5.1, 0], length, half)).toBe(0);
    expect(screenLineCapCoverage([-4, 4], length, half)).toBe(0);
    expect(screenLineCapCoverage([105, 0], length, half)).toBe(1);
    expect(screenLineCapCoverage([103, -4], length, half)).toBe(1);
    expect(screenLineCapCoverage([105.1, 0], length, half)).toBe(0);
    expect(screenLineCapCoverage([104, 4], length, half)).toBe(0);
  });

  it("treats a zero-length segment as one disc", () => {
    expect(screenLineCapCoverage([3, 4], 0, half)).toBe(1);
    expect(screenLineCapCoverage([4, 4], 0, half)).toBe(0);
  });

  it("rejects non-finite input, a negative length and a non-positive half width", () => {
    expect(() => screenLineCapCoverage([Number.NaN, 0], length, half)).toThrow(RangeError);
    expect(() => screenLineCapCoverage([0, Number.POSITIVE_INFINITY], length, half)).toThrow(RangeError);
    expect(() => screenLineCapCoverage([0, 0], Number.NaN, half)).toThrow(RangeError);
    expect(() => screenLineCapCoverage([0, 0], -1, half)).toThrow(RangeError);
    expect(() => screenLineCapCoverage([0, 0], length, 0)).toThrow(RangeError);
  });
});

describe("screenLineDash", () => {
  it("is 1 inside a dash and 0 inside a gap", () => {
    expect(screenLineDash(0, 10, 5)).toBe(1);
    expect(screenLineDash(9.9, 10, 5)).toBe(1);
    expect(screenLineDash(10, 10, 5)).toBe(0);
    expect(screenLineDash(14.9, 10, 5)).toBe(0);
    expect(screenLineDash(15, 10, 5)).toBe(1);
  });

  it("repeats with the period dash + gap, also for negative arc lengths", () => {
    for (const arc of [0, 3, 9.5, 10, 12, 14.5]) {
      const expected = screenLineDash(arc, 10, 5);
      for (let k = -3; k <= 6; k += 1) {
        expect(screenLineDash(arc + k * 15, 10, 5)).toBe(expected);
      }
    }
  });

  it("is a solid line when the gap is 0", () => {
    expect(screenLineDash(7, 4, 0)).toBe(1);
    expect(screenLineDash(1234.5, 4, 0)).toBe(1);
  });

  it("rejects non-finite input and a period that is not above 0", () => {
    expect(() => screenLineDash(Number.NaN, 1, 1)).toThrow(RangeError);
    expect(() => screenLineDash(0, Number.POSITIVE_INFINITY, 1)).toThrow(RangeError);
    expect(() => screenLineDash(0, 1, Number.NaN)).toThrow(RangeError);
    expect(() => screenLineDash(0, 0, 0)).toThrow(RangeError);
    expect(() => screenLineDash(0, 2, -2)).toThrow(RangeError);
  });
});

/**
 * Rewrites TypeScript or WGSL source into one comparable spelling: no comments or spaces, camelCase names, no float
 * suffixes, vector indices as swizzles, no `Math.` prefix and no trailing commas.
 *
 * @param text - Source text of screen-line.ts or screen-line.wgsl.
 * @returns The normalised text.
 */
function normalizeSource(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/\b(const|let|var)\b/g, "")
    .replace(/: f32/g, "")
    .replace(/SCREEN_LINE_/g, "")
    .replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
    .replace(/viewportHPx/g, "viewportHeightPx")
    .replace(/\[0\]/g, ".x")
    .replace(/\[1\]/g, ".y")
    .replace(/\[2\]/g, ".z")
    .replace(/\[3\]/g, ".w")
    .replace(/(\d)\.0\b/g, "$1")
    .replace(/Math\./g, "")
    .replace(/\s+/g, "");
}

/** Normalised formula and constant fragments that screen-line.ts and screen-line.wgsl must both contain. */
const TWIN_FRAGMENTS: readonly string[] = [
  "NEAR_W=1e-4",
  "MIN_SEGMENT_PX=1e-6",
  "((widthPx/2)*2*clipW)/(p11*viewportHeightPx)",
  "t=(NEAR_W-behind.w)/(inside.w-behind.w)",
  "p0.w<NEAR_W",
  "p1.w<NEAR_W",
  "lengthPx<MIN_SEGMENT_PX",
  "side*halfWidthPx*",
  "outward*halfWidthPx*",
  "end<0.5",
  "localPx.x>=0&&localPx.x<=lengthPx&&abs(localPx.y)<=halfWidthPx",
  "distanceToStart<=halfWidthPx||distanceToEnd<=halfWidthPx",
  "period=dashPx+gapPx",
  "phase=arcPx-period*floor(arcPx/period)",
  "phase<dashPx",
];

/** Formulas written differently in TypeScript and WGSL: the normalised form each file must contain. */
const TWIN_FORM_PAIRS: readonly { readonly name: string; readonly ts: string; readonly wgsl: string }[] = [
  {
    name: "screen delta",
    ts: "deltaX=(b.x/b.w-a.x/a.w)*halfViewportX",
    wgsl: "delta=(b.xy/b.w-a.xy/a.w)*halfViewport",
  },
  {
    name: "perpendicular offset",
    ts: "side*halfWidthPx*-dirY+",
    wgsl: "side*halfWidthPx*vec2<f32>(-dir.y,dir.x)+",
  },
  {
    name: "distance to the end point",
    ts: "distanceToEnd=hypot(localPx.x-lengthPx,localPx.y)",
    wgsl: "distanceToEnd=length(vec2<f32>(localPx.x-lengthPx,localPx.y))",
  },
  {
    name: "corner base selection",
    ts: "base=end<0.5?a:b",
    wgsl: "base=b;if(end<0.5){base=a;}",
  },
];

describe("screen-line.wgsl", () => {
  const source = readFileSync(new URL("./screen-line.wgsl", import.meta.url), "utf8");

  it("keeps the TypeScript formulas and clamp constants in the shader twin", () => {
    const tsSource = normalizeSource(readFileSync(new URL("./screen-line.ts", import.meta.url), "utf8"));
    const wgslSource = normalizeSource(source);
    for (const fragment of TWIN_FRAGMENTS) {
      expect(tsSource, "TypeScript twin lacks " + fragment).toContain(fragment);
      expect(wgslSource, "WGSL twin lacks " + fragment).toContain(fragment);
    }
  });

  it("keeps each differently written formula in both files", () => {
    const tsSource = normalizeSource(readFileSync(new URL("./screen-line.ts", import.meta.url), "utf8"));
    const wgslSource = normalizeSource(source);
    for (const pair of TWIN_FORM_PAIRS) {
      expect(tsSource, "TypeScript twin lacks the " + pair.name).toContain(pair.ts);
      expect(wgslSource, "WGSL twin lacks the " + pair.name).toContain(pair.wgsl);
    }
  });

  it("has no bindings or entry points, so a layer shader can prepend it", () => {
    for (const forbidden of ["@group", "@binding", "@vertex", "@fragment", "@compute"]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
