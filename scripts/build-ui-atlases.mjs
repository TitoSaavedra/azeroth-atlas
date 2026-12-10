/**
 * Deterministic generator for UI atlases:
 * - True 3-channel MSDF glyph atlas (`glyphs/glyphs.png` + `glyphs/metrics.json`) covering ASCII `0x20..0x7E` plus
 *   Spanish/English accented letters and punctuation (`áéíóúüñÁÉÍÓÚÜÑ¿¡…·–—°`).
 * - KTX2 v2 icon atlas (`icons/icons.ktx2` + `icons/index.json`) with `VK_FORMAT_R8G8B8A8_UNORM` (`vkFormat = 37`)
 *   and ZLIB supercompression (`scheme = 3`) containing crisp geometric sprites for all map pin categories.
 *
 * Usage: `node scripts/build-ui-atlases.mjs --out <dir>`
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { argv, exit } from "node:process";
import { deflateSync } from "node:zlib";

/** Required ES/EN character set matching `packages/engine/src/formats/glyph-atlas.ts`. */
const REQUIRED_CHARSET_ES_EN =
  " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~" +
  "áéíóúüñÁÉÍÓÚÜÑ¿¡…·–—°";

/** Atlas dimensions and MSDF parameters for the glyph atlas. */
const GLYPH_ATLAS_SIZE = 512;
const GLYPH_CELL_SIZE = 40;
const GLYPH_GRID_COLS = 12;
const GLYPH_NOMINAL_SIZE = 32;
const GLYPH_DISTANCE_RANGE = 4;

/** Atlas dimensions for the icon atlas. */
const ICON_ATLAS_SIZE = 512;
const ICON_CELL_SIZE = 64;
const ICON_GRID_COLS = 8;

/** Ordered list of semantic icon sprite names. */
const ICON_NAMES = [
  "vendor",
  "repair",
  "innkeeper",
  "banker",
  "auctioneer",
  "stable",
  "class_trainer",
  "prof_trainer",
  "spirit",
  "mailbox",
  "barber",
  "transmogrifier",
  "flight_master",
  "flight_alliance",
  "flight_horde",
  "flight_neutral",
  "transport",
  "zeppelin",
  "boat",
  "tram",
  "portal",
  "user",
  "default",
];

/**
 * Parses `--out <dir>` from CLI arguments.
 *
 * @param args - Process argument slice (`process.argv.slice(2)`).
 * @returns Resolved output directory path.
 * @throws {Error} When `--out` is missing or empty.
 */
function parseArgs(args) {
  let outDir = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && i + 1 < args.length) {
      outDir = args[i + 1];
      i += 1;
    }
  }
  if (!outDir || outDir.trim().length === 0) {
    throw new Error("Usage: node scripts/build-ui-atlases.mjs --out <dir>");
  }
  return resolve(outDir);
}

/**
 * Clamps a value to `[lo, hi]`.
 *
 * @param v - Input value.
 * @param lo - Lower bound.
 * @param hi - Upper bound.
 * @returns Clamped value.
 */
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Smoothstep interpolation between `edge0` and `edge1`.
 *
 * @param edge0 - Start edge.
 * @param edge1 - End edge.
 * @param x - Input coordinate.
 * @returns Smoothly interpolated value in `[0, 1]`.
 */
function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Builds a convex 4-vertex oriented rectangle from a stroke segment `(x0, y0) -> (x1, y1)` with half-width `hw`.
 *
 * @param x0 - Start X in em space.
 * @param y0 - Start Y in em space.
 * @param x1 - End X in em space.
 * @param y1 - End Y in em space.
 * @param hw - Half stroke width in em space.
 * @returns Polygon object with 4 CCW vertices and edge color masks, or `null` if degenerate.
 */
function strokeRect(x0, y0, x1, y1, hw) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    return null;
  }
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy * hw;
  const ny = ux * hw;
  const ex = ux * (hw * 0.45);
  const ey = uy * (hw * 0.45);
  const verts = [
    [x0 - ex - nx, y0 - ey - ny],
    [x1 + ex - nx, y1 + ey - ny],
    [x1 + ex + nx, y1 + ey + ny],
    [x0 - ex + nx, y0 - ey + ny],
  ];
  // Edge colors: 6 = CYAN (G,B), 5 = MAGENTA (R,B), 3 = YELLOW (R,G).
  // Adjacent edges share at most 1 channel so median(R,G,B) preserves sharp 90-degree corners.
  const colors = [6, 5, 3, 5];
  return { kind: "poly", verts, colors };
}

/**
 * Builds a circular dot shape primitive.
 *
 * @param cx - Center X in em space.
 * @param cy - Center Y in em space.
 * @param r - Radius in em space.
 * @returns Circle primitive.
 */
function dotShape(cx, cy, r) {
  return { kind: "circle", cx, cy, r };
}

/**
 * Builds polyline stroke rectangles from a sequence of points.
 *
 * @param pts - Array of `[x, y]` points in em space.
 * @param hw - Half stroke width.
 * @returns Array of polygon primitives.
 */
function polyline(pts, hw) {
  const out = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const seg = strokeRect(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], hw);
    if (seg !== null) {
      out.push(seg);
    }
  }
  return out;
}

/**
 * Generates points along an elliptical arc.
 *
 * @param cx - Center X.
 * @param cy - Center Y.
 * @param rx - Horizontal radius.
 * @param ry - Vertical radius.
 * @param a0 - Start angle in radians.
 * @param a1 - End angle in radians.
 * @param steps - Number of segments.
 * @returns Array of `[x, y]` points.
 */
function arcPoints(cx, cy, rx, ry, a0, a1, steps) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return pts;
}

/**
 * Returns base geometric vector shapes and advance width for an ASCII or punctuation character.
 *
 * @param ch - Single character.
 * @returns Object with `advance` (em units) and `shapes` array.
 */
function baseGlyphDefinition(ch) {
  const hw = 0.048;
  const L = 0.1;
  const R = 0.54;
  const M = 0.32;
  const B = 0.0;
  const H = 0.72;
  const X = 0.48;
  const D = -0.18;
  const mid = 0.36;

  switch (ch) {
    case " ":
      return { advance: 0.32, shapes: [] };
    case "!":
      return {
        advance: 0.3,
        shapes: [
          ...polyline(
            [
              [0.15, 0.2],
              [0.15, H],
            ],
            hw,
          ),
          dotShape(0.15, 0.06, 0.055),
        ],
      };
    case "¡":
      return {
        advance: 0.3,
        shapes: [
          ...polyline(
            [
              [0.15, 0.52],
              [0.15, B],
            ],
            hw,
          ),
          dotShape(0.15, 0.66, 0.055),
        ],
      };
    case '"':
      return {
        advance: 0.38,
        shapes: [
          ...polyline(
            [
              [0.12, 0.54],
              [0.12, H],
            ],
            hw * 0.8,
          ),
          ...polyline(
            [
              [0.26, 0.54],
              [0.26, H],
            ],
            hw * 0.8,
          ),
        ],
      };
    case "#":
      return {
        advance: 0.62,
        shapes: [
          ...polyline(
            [
              [0.18, B],
              [0.24, H],
            ],
            hw * 0.85,
          ),
          ...polyline(
            [
              [0.38, B],
              [0.44, H],
            ],
            hw * 0.85,
          ),
          ...polyline(
            [
              [0.08, 0.24],
              [0.54, 0.24],
            ],
            hw * 0.85,
          ),
          ...polyline(
            [
              [0.1, 0.48],
              [0.56, 0.48],
            ],
            hw * 0.85,
          ),
        ],
      };
    case "$":
      return {
        advance: 0.62,
        shapes: [
          ...polyline(
            [
              [M, D * 0.5],
              [M, H + 0.08],
            ],
            hw * 0.8,
          ),
          ...polyline(
            [
              [R, 0.62],
              [L, 0.62],
              [L, mid],
              [R, mid],
              [R, 0.08],
              [L, 0.08],
            ],
            hw * 0.9,
          ),
        ],
      };
    case "%":
      return {
        advance: 0.66,
        shapes: [
          ...polyline(
            [
              [L, B],
              [R + 0.04, H],
            ],
            hw * 0.85,
          ),
          ...polyline(arcPoints(0.18, 0.58, 0.09, 0.09, 0, Math.PI * 2, 8), hw * 0.7),
          ...polyline(arcPoints(0.48, 0.14, 0.09, 0.09, 0, Math.PI * 2, 8), hw * 0.7),
        ],
      };
    case "&":
      return {
        advance: 0.64,
        shapes: [
          ...polyline(
            [
              [R, B],
              [0.16, 0.54],
              [0.24, H],
              [0.42, H],
              [0.44, 0.56],
              [L, 0.22],
              [0.16, B],
              [0.4, B],
              [R, 0.26],
            ],
            hw * 0.9,
          ),
        ],
      };
    case "'":
      return {
        advance: 0.24,
        shapes: polyline(
          [
            [0.12, 0.52],
            [0.12, H],
          ],
          hw * 0.85,
        ),
      };
    case "(":
      return {
        advance: 0.34,
        shapes: polyline(arcPoints(0.32, 0.32, 0.2, 0.44, Math.PI * 0.65, Math.PI * 1.35, 8), hw * 0.9),
      };
    case ")":
      return {
        advance: 0.34,
        shapes: polyline(arcPoints(0.02, 0.32, 0.2, 0.44, -Math.PI * 0.35, Math.PI * 0.35, 8), hw * 0.9),
      };
    case "*":
      return {
        advance: 0.48,
        shapes: [
          ...polyline(
            [
              [0.24, 0.36],
              [0.24, H],
            ],
            hw * 0.75,
          ),
          ...polyline(
            [
              [0.09, 0.45],
              [0.39, 0.63],
            ],
            hw * 0.75,
          ),
          ...polyline(
            [
              [0.39, 0.45],
              [0.09, 0.63],
            ],
            hw * 0.75,
          ),
        ],
      };
    case "+":
      return {
        advance: 0.56,
        shapes: [
          ...polyline(
            [
              [0.28, 0.14],
              [0.28, 0.56],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.08, 0.35],
              [0.48, 0.35],
            ],
            hw,
          ),
        ],
      };
    case ",":
      return {
        advance: 0.28,
        shapes: polyline(
          [
            [0.16, 0.08],
            [0.1, -0.1],
          ],
          hw * 0.95,
        ),
      };
    case "-":
      return {
        advance: 0.42,
        shapes: polyline(
          [
            [0.08, 0.34],
            [0.34, 0.34],
          ],
          hw,
        ),
      };
    case "–":
      return {
        advance: 0.56,
        shapes: polyline(
          [
            [0.06, 0.34],
            [0.5, 0.34],
          ],
          hw,
        ),
      };
    case "—":
      return {
        advance: 0.72,
        shapes: polyline(
          [
            [0.04, 0.34],
            [0.68, 0.34],
          ],
          hw,
        ),
      };
    case ".":
      return { advance: 0.28, shapes: [dotShape(0.14, 0.06, 0.055)] };
    case "·":
      return { advance: 0.3, shapes: [dotShape(0.15, 0.35, 0.055)] };
    case "…":
      return {
        advance: 0.64,
        shapes: [dotShape(0.12, 0.06, 0.05), dotShape(0.32, 0.06, 0.05), dotShape(0.52, 0.06, 0.05)],
      };
    case "°":
      return { advance: 0.38, shapes: polyline(arcPoints(0.19, 0.6, 0.1, 0.1, 0, Math.PI * 2, 10), hw * 0.75) };
    case "/":
      return {
        advance: 0.42,
        shapes: polyline(
          [
            [0.08, -0.06],
            [0.34, H + 0.04],
          ],
          hw * 0.9,
        ),
      };
    case ":":
      return { advance: 0.28, shapes: [dotShape(0.14, 0.08, 0.055), dotShape(0.14, 0.42, 0.055)] };
    case ";":
      return {
        advance: 0.28,
        shapes: [
          dotShape(0.14, 0.42, 0.055),
          ...polyline(
            [
              [0.15, 0.08],
              [0.09, -0.1],
            ],
            hw * 0.9,
          ),
        ],
      };
    case "<":
      return {
        advance: 0.56,
        shapes: polyline(
          [
            [0.46, 0.12],
            [0.1, 0.35],
            [0.46, 0.58],
          ],
          hw,
        ),
      };
    case "=":
      return {
        advance: 0.56,
        shapes: [
          ...polyline(
            [
              [0.08, 0.24],
              [0.48, 0.24],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.08, 0.46],
              [0.48, 0.46],
            ],
            hw,
          ),
        ],
      };
    case ">":
      return {
        advance: 0.56,
        shapes: polyline(
          [
            [0.1, 0.12],
            [0.46, 0.35],
            [0.1, 0.58],
          ],
          hw,
        ),
      };
    case "?":
      return {
        advance: 0.56,
        shapes: [
          ...polyline(arcPoints(0.28, 0.55, 0.16, 0.16, Math.PI * 0.95, -Math.PI * 0.25, 8), hw * 0.95),
          ...polyline(
            [
              [0.4, 0.44],
              [0.28, 0.34],
              [0.28, 0.2],
            ],
            hw * 0.95,
          ),
          dotShape(0.28, 0.06, 0.055),
        ],
      };
    case "¿":
      return {
        advance: 0.56,
        shapes: [
          ...polyline(arcPoints(0.28, 0.17, 0.16, 0.16, -Math.PI * 0.05, Math.PI * 1.25, 8), hw * 0.95),
          ...polyline(
            [
              [0.16, 0.28],
              [0.28, 0.38],
              [0.28, 0.52],
            ],
            hw * 0.95,
          ),
          dotShape(0.28, 0.66, 0.055),
        ],
      };
    case "@":
      return {
        advance: 0.72,
        shapes: [
          ...polyline(arcPoints(0.36, 0.36, 0.26, 0.3, -Math.PI * 0.25, Math.PI * 1.75, 14), hw * 0.8),
          ...polyline(arcPoints(0.36, 0.36, 0.12, 0.14, 0, Math.PI * 2, 10), hw * 0.8),
        ],
      };
    case "[":
      return {
        advance: 0.34,
        shapes: polyline(
          [
            [0.26, -0.06],
            [0.12, -0.06],
            [0.12, H + 0.04],
            [0.26, H + 0.04],
          ],
          hw * 0.9,
        ),
      };
    case "\\":
      return {
        advance: 0.42,
        shapes: polyline(
          [
            [0.08, H + 0.04],
            [0.34, -0.06],
          ],
          hw * 0.9,
        ),
      };
    case "]":
      return {
        advance: 0.34,
        shapes: polyline(
          [
            [0.08, -0.06],
            [0.22, -0.06],
            [0.22, H + 0.04],
            [0.08, H + 0.04],
          ],
          hw * 0.9,
        ),
      };
    case "^":
      return {
        advance: 0.48,
        shapes: polyline(
          [
            [0.1, 0.46],
            [0.24, H],
            [0.38, 0.46],
          ],
          hw * 0.9,
        ),
      };
    case "_":
      return {
        advance: 0.54,
        shapes: polyline(
          [
            [0.04, -0.08],
            [0.5, -0.08],
          ],
          hw,
        ),
      };
    case "`":
      return {
        advance: 0.32,
        shapes: polyline(
          [
            [0.1, H],
            [0.22, 0.56],
          ],
          hw * 0.9,
        ),
      };
    case "{":
      return {
        advance: 0.38,
        shapes: polyline(
          [
            [0.28, -0.06],
            [0.18, 0.02],
            [0.18, 0.26],
            [0.1, 0.34],
            [0.18, 0.42],
            [0.18, 0.66],
            [0.28, H + 0.04],
          ],
          hw * 0.85,
        ),
      };
    case "|":
      return {
        advance: 0.28,
        shapes: polyline(
          [
            [0.14, -0.12],
            [0.14, H + 0.08],
          ],
          hw * 0.9,
        ),
      };
    case "}":
      return {
        advance: 0.38,
        shapes: polyline(
          [
            [0.1, -0.06],
            [0.2, 0.02],
            [0.2, 0.26],
            [0.28, 0.34],
            [0.2, 0.42],
            [0.2, 0.66],
            [0.1, H + 0.04],
          ],
          hw * 0.85,
        ),
      };
    case "~":
      return {
        advance: 0.56,
        shapes: polyline(
          [
            [0.08, 0.36],
            [0.2, 0.46],
            [0.36, 0.26],
            [0.48, 0.36],
          ],
          hw * 0.9,
        ),
      };

    // Digits 0-9
    case "0":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(arcPoints(0.3, 0.36, 0.2, 0.36, 0, Math.PI * 2, 12), hw),
          ...polyline(
            [
              [0.18, 0.16],
              [0.42, 0.56],
            ],
            hw * 0.7,
          ),
        ],
      };
    case "1":
      return {
        advance: 0.56,
        shapes: [
          ...polyline(
            [
              [0.16, 0.56],
              [0.3, H],
              [0.3, B],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.14, B],
              [0.46, B],
            ],
            hw,
          ),
        ],
      };
    case "2":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(arcPoints(0.3, 0.54, 0.19, 0.18, Math.PI * 0.9, -Math.PI * 0.15, 8), hw),
          ...polyline(
            [
              [0.48, 0.48],
              [0.12, B],
              [0.5, B],
            ],
            hw,
          ),
        ],
      };
    case "3":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(arcPoints(0.28, 0.54, 0.19, 0.18, Math.PI * 0.85, -Math.PI * 0.5, 8), hw),
          ...polyline(arcPoints(0.28, 0.18, 0.2, 0.18, Math.PI * 0.5, -Math.PI * 0.85, 8), hw),
        ],
      };
    case "4":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(
            [
              [0.44, B],
              [0.44, H],
              [0.1, 0.24],
              [0.52, 0.24],
            ],
            hw,
          ),
        ],
      };
    case "5":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(
            [
              [0.48, H],
              [0.14, H],
              [0.14, 0.38],
              [0.32, 0.38],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.3, 0.19, 0.2, 0.19, Math.PI * 0.45, -Math.PI * 0.85, 8), hw),
        ],
      };
    case "6":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(
            [
              [0.46, H],
              [0.22, 0.64],
              [0.12, 0.34],
              [0.12, 0.18],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.31, 0.2, 0.19, 0.2, 0, Math.PI * 2, 10), hw),
        ],
      };
    case "7":
      return {
        advance: 0.6,
        shapes: polyline(
          [
            [0.1, H],
            [0.5, H],
            [0.24, B],
          ],
          hw,
        ),
      };
    case "8":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(arcPoints(0.3, 0.54, 0.17, 0.17, 0, Math.PI * 2, 10), hw),
          ...polyline(arcPoints(0.3, 0.19, 0.19, 0.19, 0, Math.PI * 2, 10), hw),
        ],
      };
    case "9":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(arcPoints(0.29, 0.52, 0.19, 0.2, 0, Math.PI * 2, 10), hw),
          ...polyline(
            [
              [0.48, 0.52],
              [0.46, 0.2],
              [0.2, B],
            ],
            hw,
          ),
        ],
      };

    // Uppercase A-Z
    case "A":
      return {
        advance: 0.64,
        shapes: [
          ...polyline(
            [
              [L, B],
              [M, H],
              [R, B],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.18, 0.24],
              [0.46, 0.24],
            ],
            hw,
          ),
        ],
      };
    case "B":
      return {
        advance: 0.64,
        shapes: [
          ...polyline(
            [
              [L, B],
              [L, H],
              [0.36, H],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.35, 0.55, 0.16, 0.17, Math.PI * 0.5, -Math.PI * 0.5, 6), hw),
          ...polyline(
            [
              [L, 0.38],
              [0.38, 0.38],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.37, 0.19, 0.17, 0.19, Math.PI * 0.5, -Math.PI * 0.5, 6), hw),
          ...polyline(
            [
              [L, B],
              [0.38, B],
            ],
            hw,
          ),
        ],
      };
    case "C":
      return {
        advance: 0.64,
        shapes: polyline(arcPoints(0.35, 0.36, 0.24, 0.36, Math.PI * 0.22, Math.PI * 1.78, 12), hw),
      };
    case "D":
      return {
        advance: 0.64,
        shapes: [
          ...polyline(
            [
              [L, B],
              [L, H],
              [0.28, H],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.28, 0.36, 0.26, 0.36, Math.PI * 0.5, -Math.PI * 0.5, 10), hw),
          ...polyline(
            [
              [L, B],
              [0.28, B],
            ],
            hw,
          ),
        ],
      };
    case "E":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(
            [
              [R - 0.04, H],
              [L, H],
              [L, B],
              [R - 0.04, B],
            ],
            hw,
          ),
          ...polyline(
            [
              [L, mid],
              [0.44, mid],
            ],
            hw,
          ),
        ],
      };
    case "F":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [R - 0.04, H],
              [L, H],
              [L, B],
            ],
            hw,
          ),
          ...polyline(
            [
              [L, mid],
              [0.44, mid],
            ],
            hw,
          ),
        ],
      };
    case "G":
      return {
        advance: 0.66,
        shapes: [
          ...polyline(arcPoints(0.34, 0.36, 0.24, 0.36, Math.PI * 0.2, Math.PI * 1.95, 12), hw),
          ...polyline(
            [
              [0.36, mid],
              [0.56, mid],
              [0.56, 0.06],
            ],
            hw,
          ),
        ],
      };
    case "H":
      return {
        advance: 0.64,
        shapes: [
          ...polyline(
            [
              [L, B],
              [L, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [R, B],
              [R, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [L, mid],
              [R, mid],
            ],
            hw,
          ),
        ],
      };
    case "I":
      return {
        advance: 0.34,
        shapes: [
          ...polyline(
            [
              [0.17, B],
              [0.17, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.08, H],
              [0.26, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.08, B],
              [0.26, B],
            ],
            hw,
          ),
        ],
      };
    case "J":
      return {
        advance: 0.54,
        shapes: [
          ...polyline(
            [
              [0.42, H],
              [0.42, 0.2],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.25, 0.2, 0.17, 0.2, 0, -Math.PI * 0.9, 8), hw),
        ],
      };
    case "K":
      return {
        advance: 0.62,
        shapes: [
          ...polyline(
            [
              [L, B],
              [L, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [R, H],
              [L, mid],
              [R, B],
            ],
            hw,
          ),
        ],
      };
    case "L":
      return {
        advance: 0.56,
        shapes: polyline(
          [
            [L, H],
            [L, B],
            [R - 0.04, B],
          ],
          hw,
        ),
      };
    case "M":
      return {
        advance: 0.74,
        shapes: polyline(
          [
            [L, B],
            [L, H],
            [0.37, 0.2],
            [0.64, H],
            [0.64, B],
          ],
          hw,
        ),
      };
    case "N":
      return {
        advance: 0.66,
        shapes: polyline(
          [
            [L, B],
            [L, H],
            [R + 0.02, B],
            [R + 0.02, H],
          ],
          hw,
        ),
      };
    case "O":
      return { advance: 0.66, shapes: polyline(arcPoints(0.33, 0.36, 0.24, 0.36, 0, Math.PI * 2, 14), hw) };
    case "P":
      return {
        advance: 0.62,
        shapes: [
          ...polyline(
            [
              [L, B],
              [L, H],
              [0.35, H],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.35, 0.53, 0.18, 0.19, Math.PI * 0.5, -Math.PI * 0.5, 8), hw),
          ...polyline(
            [
              [L, 0.34],
              [0.35, 0.34],
            ],
            hw,
          ),
        ],
      };
    case "Q":
      return {
        advance: 0.66,
        shapes: [
          ...polyline(arcPoints(0.33, 0.36, 0.24, 0.36, 0, Math.PI * 2, 14), hw),
          ...polyline(
            [
              [0.38, 0.16],
              [0.58, -0.06],
            ],
            hw,
          ),
        ],
      };
    case "R":
      return {
        advance: 0.64,
        shapes: [
          ...polyline(
            [
              [L, B],
              [L, H],
              [0.35, H],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.35, 0.53, 0.18, 0.19, Math.PI * 0.5, -Math.PI * 0.5, 8), hw),
          ...polyline(
            [
              [L, 0.34],
              [0.35, 0.34],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.34, 0.34],
              [R, B],
            ],
            hw,
          ),
        ],
      };
    case "S":
      return {
        advance: 0.62,
        shapes: [
          ...polyline(arcPoints(0.31, 0.54, 0.19, 0.18, Math.PI * 0.15, Math.PI * 1.45, 8), hw),
          ...polyline(arcPoints(0.31, 0.18, 0.2, 0.18, Math.PI * 0.45, -Math.PI * 0.85, 8), hw),
        ],
      };
    case "T":
      return {
        advance: 0.6,
        shapes: [
          ...polyline(
            [
              [0.06, H],
              [R, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.3, B],
              [0.3, H],
            ],
            hw,
          ),
        ],
      };
    case "U":
      return {
        advance: 0.64,
        shapes: [
          ...polyline(
            [
              [L, H],
              [L, 0.24],
            ],
            hw,
          ),
          ...polyline(arcPoints(M, 0.24, 0.22, 0.24, Math.PI, Math.PI * 2, 8), hw),
          ...polyline(
            [
              [R, 0.24],
              [R, H],
            ],
            hw,
          ),
        ],
      };
    case "V":
      return {
        advance: 0.64,
        shapes: polyline(
          [
            [L, H],
            [M, B],
            [R, H],
          ],
          hw,
        ),
      };
    case "W":
      return {
        advance: 0.78,
        shapes: polyline(
          [
            [0.06, H],
            [0.22, B],
            [0.39, 0.52],
            [0.56, B],
            [0.72, H],
          ],
          hw,
        ),
      };
    case "X":
      return {
        advance: 0.62,
        shapes: [
          ...polyline(
            [
              [L, H],
              [R, B],
            ],
            hw,
          ),
          ...polyline(
            [
              [R, H],
              [L, B],
            ],
            hw,
          ),
        ],
      };
    case "Y":
      return {
        advance: 0.62,
        shapes: [
          ...polyline(
            [
              [L, H],
              [M, mid],
              [R, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [M, mid],
              [M, B],
            ],
            hw,
          ),
        ],
      };
    case "Z":
      return {
        advance: 0.6,
        shapes: polyline(
          [
            [L, H],
            [R - 0.02, H],
            [L, B],
            [R - 0.02, B],
          ],
          hw,
        ),
      };

    // Lowercase a-z
    case "a":
      return {
        advance: 0.56,
        shapes: [
          ...polyline(
            [
              [0.12, 0.42],
              [0.28, X],
              [0.44, 0.42],
              [0.44, B],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.27, 0.14, 0.17, 0.14, 0, Math.PI * 2, 10), hw * 0.95),
        ],
      };
    case "b":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [0.12, B],
              [0.12, H],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.3, 0.24, 0.18, 0.24, 0, Math.PI * 2, 10), hw),
        ],
      };
    case "c":
      return {
        advance: 0.52,
        shapes: polyline(arcPoints(0.28, 0.24, 0.18, 0.24, Math.PI * 0.25, Math.PI * 1.75, 10), hw),
      };
    case "d":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [0.46, B],
              [0.46, H],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.28, 0.24, 0.18, 0.24, 0, Math.PI * 2, 10), hw),
        ],
      };
    case "e":
      return {
        advance: 0.54,
        shapes: [
          ...polyline(arcPoints(0.28, 0.24, 0.19, 0.24, 0, Math.PI * 1.8, 12), hw),
          ...polyline(
            [
              [0.1, 0.25],
              [0.47, 0.25],
            ],
            hw * 0.9,
          ),
        ],
      };
    case "f":
      return {
        advance: 0.38,
        shapes: [
          ...polyline(
            [
              [0.18, B],
              [0.18, 0.58],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.28, 0.58, 0.1, 0.14, Math.PI, Math.PI * 0.2, 6), hw),
          ...polyline(
            [
              [0.08, X],
              [0.32, X],
            ],
            hw,
          ),
        ],
      };
    case "g":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(arcPoints(0.28, 0.26, 0.18, 0.22, 0, Math.PI * 2, 10), hw),
          ...polyline(
            [
              [0.46, X],
              [0.46, -0.06],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.28, -0.06, 0.18, 0.12, 0, -Math.PI * 0.9, 6), hw),
        ],
      };
    case "h":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [0.12, B],
              [0.12, H],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.29, 0.34, 0.17, 0.14, Math.PI, 0, 6), hw),
          ...polyline(
            [
              [0.46, 0.34],
              [0.46, B],
            ],
            hw,
          ),
        ],
      };
    case "i":
      return {
        advance: 0.28,
        shapes: [
          ...polyline(
            [
              [0.14, B],
              [0.14, X],
            ],
            hw,
          ),
          dotShape(0.14, 0.65, 0.055),
        ],
      };
    case "j":
      return {
        advance: 0.3,
        shapes: [
          ...polyline(
            [
              [0.18, X],
              [0.18, -0.06],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.08, -0.06, 0.1, 0.12, 0, -Math.PI * 0.85, 6), hw),
          dotShape(0.18, 0.65, 0.055),
        ],
      };
    case "k":
      return {
        advance: 0.54,
        shapes: [
          ...polyline(
            [
              [0.12, B],
              [0.12, H],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.44, X],
              [0.12, 0.22],
              [0.46, B],
            ],
            hw,
          ),
        ],
      };
    case "l":
      return {
        advance: 0.28,
        shapes: polyline(
          [
            [0.14, B],
            [0.14, H],
          ],
          hw,
        ),
      };
    case "m":
      return {
        advance: 0.78,
        shapes: [
          ...polyline(
            [
              [0.1, B],
              [0.1, X],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.24, 0.34, 0.14, 0.14, Math.PI, 0, 6), hw),
          ...polyline(
            [
              [0.38, 0.34],
              [0.38, B],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.52, 0.34, 0.14, 0.14, Math.PI, 0, 6), hw),
          ...polyline(
            [
              [0.66, 0.34],
              [0.66, B],
            ],
            hw,
          ),
        ],
      };
    case "n":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [0.12, B],
              [0.12, X],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.29, 0.34, 0.17, 0.14, Math.PI, 0, 6), hw),
          ...polyline(
            [
              [0.46, 0.34],
              [0.46, B],
            ],
            hw,
          ),
        ],
      };
    case "o":
      return { advance: 0.56, shapes: polyline(arcPoints(0.28, 0.24, 0.19, 0.24, 0, Math.PI * 2, 12), hw) };
    case "p":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [0.12, D],
              [0.12, X],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.3, 0.24, 0.18, 0.24, 0, Math.PI * 2, 10), hw),
        ],
      };
    case "q":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [0.46, D],
              [0.46, X],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.28, 0.24, 0.18, 0.24, 0, Math.PI * 2, 10), hw),
        ],
      };
    case "r":
      return {
        advance: 0.4,
        shapes: [
          ...polyline(
            [
              [0.12, B],
              [0.12, X],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.26, 0.34, 0.14, 0.14, Math.PI, Math.PI * 0.25, 6), hw),
        ],
      };
    case "s":
      return {
        advance: 0.5,
        shapes: [
          ...polyline(arcPoints(0.25, 0.36, 0.14, 0.12, Math.PI * 0.15, Math.PI * 1.45, 6), hw * 0.95),
          ...polyline(arcPoints(0.25, 0.12, 0.15, 0.12, Math.PI * 0.45, -Math.PI * 0.85, 6), hw * 0.95),
        ],
      };
    case "t":
      return {
        advance: 0.38,
        shapes: [
          ...polyline(
            [
              [0.18, 0.66],
              [0.18, 0.08],
              [0.28, B],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.06, X],
              [0.3, X],
            ],
            hw,
          ),
        ],
      };
    case "u":
      return {
        advance: 0.58,
        shapes: [
          ...polyline(
            [
              [0.12, X],
              [0.12, 0.16],
            ],
            hw,
          ),
          ...polyline(arcPoints(0.29, 0.16, 0.17, 0.16, Math.PI, Math.PI * 2, 6), hw),
          ...polyline(
            [
              [0.46, X],
              [0.46, B],
            ],
            hw,
          ),
        ],
      };
    case "v":
      return {
        advance: 0.54,
        shapes: polyline(
          [
            [0.08, X],
            [0.27, B],
            [0.46, X],
          ],
          hw,
        ),
      };
    case "w":
      return {
        advance: 0.72,
        shapes: polyline(
          [
            [0.06, X],
            [0.2, B],
            [0.36, 0.36],
            [0.52, B],
            [0.66, X],
          ],
          hw,
        ),
      };
    case "x":
      return {
        advance: 0.52,
        shapes: [
          ...polyline(
            [
              [0.08, X],
              [0.44, B],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.44, X],
              [0.08, B],
            ],
            hw,
          ),
        ],
      };
    case "y":
      return {
        advance: 0.54,
        shapes: [
          ...polyline(
            [
              [0.08, X],
              [0.27, 0.06],
            ],
            hw,
          ),
          ...polyline(
            [
              [0.46, X],
              [0.18, D],
            ],
            hw,
          ),
        ],
      };
    case "z":
      return {
        advance: 0.5,
        shapes: polyline(
          [
            [0.08, X],
            [0.42, X],
            [0.08, B],
            [0.42, B],
          ],
          hw,
        ),
      };
    default:
      return {
        advance: 0.56,
        shapes: polyline(
          [
            [0.1, B],
            [0.46, B],
            [0.46, H],
            [0.1, H],
            [0.1, B],
          ],
          hw,
        ),
      };
  }
}

/**
 * Returns the full geometric definition for any character in `REQUIRED_CHARSET_ES_EN`, composing accents where needed.
 *
 * @param ch - Single UTF-8 character.
 * @returns Object with `advance` and `shapes`.
 */
function glyphDefinition(ch) {
  const accented = {
    á: ["a", "acute", false],
    é: ["e", "acute", false],
    í: ["i", "acute", false],
    ó: ["o", "acute", false],
    ú: ["u", "acute", false],
    ü: ["u", "diaeresis", false],
    ñ: ["n", "tilde", false],
    Á: ["A", "acute", true],
    É: ["E", "acute", true],
    Í: ["I", "acute", true],
    Ó: ["O", "acute", true],
    Ú: ["U", "acute", true],
    Ü: ["U", "diaeresis", true],
    Ñ: ["N", "tilde", true],
  };
  const spec = accented[ch];
  if (!spec) {
    return baseGlyphDefinition(ch);
  }
  const [baseChar, mark, isUpper] = spec;
  const base = baseGlyphDefinition(baseChar);
  // Drop dot of lowercase 'i' before adding acute accent.
  const shapes = baseChar === "i" ? base.shapes.filter((s) => s.kind !== "circle") : [...base.shapes];
  const cx = base.advance * 0.5;
  const yBase = isUpper ? 0.8 : 0.6;
  const hw = 0.04;
  if (mark === "acute") {
    shapes.push(
      ...polyline(
        [
          [cx - 0.05, yBase],
          [cx + 0.09, yBase + 0.14],
        ],
        hw,
      ),
    );
  } else if (mark === "diaeresis") {
    shapes.push(dotShape(cx - 0.09, yBase + 0.06, 0.048), dotShape(cx + 0.09, yBase + 0.06, 0.048));
  } else if (mark === "tilde") {
    shapes.push(
      ...polyline(
        [
          [cx - 0.16, yBase + 0.02],
          [cx - 0.05, yBase + 0.1],
          [cx + 0.05, yBase],
          [cx + 0.16, yBase + 0.08],
        ],
        hw,
      ),
    );
  }
  return { advance: base.advance, shapes };
}

/**
 * Evaluates exact 3-channel MSDF signed distances `(r, g, b)` for a single convex polygon at point `(px, py)`.
 *
 * Inside the polygon is positive; outside is negative.
 *
 * @param poly - Polygon primitive with `verts` (CCW) and `colors`.
 * @param px - Sample X in em space.
 * @param py - Sample Y in em space.
 * @returns Tuple `[r, g, b]` of signed distances in em units.
 */
function evalPolyMsdf(poly, px, py) {
  const { verts, colors } = poly;
  const n = verts.length;
  let inside = true;
  let minR = Infinity;
  let minG = Infinity;
  let minB = Infinity;
  let bestAbsR = Infinity;
  let bestAbsG = Infinity;
  let bestAbsB = Infinity;
  let signedR = -Infinity;
  let signedG = -Infinity;
  let signedB = -Infinity;

  for (let i = 0; i < n; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const elen = Math.hypot(ex, ey);
    const ux = ex / elen;
    const uy = ey / elen;
    // Inward normal for CCW polygon.
    const nx = -uy;
    const ny = ux;
    const rx = px - a[0];
    const ry = py - a[1];
    // Signed pseudo-distance to the infinite edge line (positive on inside half-plane).
    const lineSd = rx * nx + ry * ny;
    if (lineSd < 0) {
      inside = false;
    }
    const t = clamp((rx * ux + ry * uy) / elen, 0, 1);
    const cx = a[0] + ex * t;
    const cy = a[1] + ey * t;
    const segDist = Math.hypot(px - cx, py - cy);
    // Use pseudo-distance for sharp corner preservation on convex polygons.
    const pseudoSd = lineSd < 0 ? Math.min(lineSd, -segDist * 0.5) : lineSd;
    const absSeg = segDist;
    const mask = colors[i];

    if ((mask & 1) !== 0) {
      if (lineSd < minR) {
        minR = lineSd;
      }
      if (absSeg < bestAbsR) {
        bestAbsR = absSeg;
        signedR = pseudoSd;
      }
    }
    if ((mask & 2) !== 0) {
      if (lineSd < minG) {
        minG = lineSd;
      }
      if (absSeg < bestAbsG) {
        bestAbsG = absSeg;
        signedG = pseudoSd;
      }
    }
    if ((mask & 4) !== 0) {
      if (lineSd < minB) {
        minB = lineSd;
      }
      if (absSeg < bestAbsB) {
        bestAbsB = absSeg;
        signedB = pseudoSd;
      }
    }
  }

  if (inside) {
    return [minR, minG, minB];
  }
  return [Math.min(signedR, minR), Math.min(signedG, minG), Math.min(signedB, minB)];
}

/**
 * Generates the 512x512 RGBA8 MSDF glyph atlas and version 1 `metrics.json` object.
 *
 * @returns Object with `pixels` (`Uint8Array`) and `metrics` (JSON-serializable object).
 */
function buildGlyphAtlas() {
  const width = GLYPH_ATLAS_SIZE;
  const height = GLYPH_ATLAS_SIZE;
  const pixels = new Uint8Array(width * height * 4);
  // Initialize background to outside (0, 0, 0, 255).
  for (let i = 0; i < width * height; i++) {
    pixels[i * 4 + 3] = 255;
  }

  const glyphs = [];
  const chars = [...REQUIRED_CHARSET_ES_EN];
  const padPx = 4;
  const innerPx = GLYPH_CELL_SIZE - padPx * 2;
  // Map em range [-0.1, 0.9] x [-0.25, 0.95] into cell.
  const emMinX = -0.08;
  const emSpan = 1.08;
  const emMinY = -0.24;
  const scalePxPerEm = innerPx / emSpan;
  const rangeEm = GLYPH_DISTANCE_RANGE / scalePxPerEm;

  for (let idx = 0; idx < chars.length; idx++) {
    const ch = chars[idx];
    const codepoint = ch.codePointAt(0);
    const def = glyphDefinition(ch);

    if (def.shapes.length === 0) {
      glyphs.push({
        codepoint,
        char: ch,
        advance: Number(def.advance.toFixed(4)),
      });
      continue;
    }

    const col = idx % GLYPH_GRID_COLS;
    const row = Math.floor(idx / GLYPH_GRID_COLS);
    const cellX = col * GLYPH_CELL_SIZE;
    const cellY = row * GLYPH_CELL_SIZE;

    for (let ly = 0; ly < GLYPH_CELL_SIZE; ly++) {
      // Top of cell corresponds to top of em box (y up in em space, y down in PNG).
      const emY = emMinY + ((GLYPH_CELL_SIZE - padPx - (ly + 0.5)) / innerPx) * emSpan;
      const py = cellY + ly;
      for (let lx = 0; lx < GLYPH_CELL_SIZE; lx++) {
        const emX = emMinX + ((lx + 0.5 - padPx) / innerPx) * emSpan;
        let maxR = -1e9;
        let maxG = -1e9;
        let maxB = -1e9;

        for (let s = 0; s < def.shapes.length; s++) {
          const shape = def.shapes[s];
          if (shape.kind === "circle") {
            const sd = shape.r - Math.hypot(emX - shape.cx, emY - shape.cy);
            if (sd > maxR) {
              maxR = sd;
            }
            if (sd > maxG) {
              maxG = sd;
            }
            if (sd > maxB) {
              maxB = sd;
            }
          } else {
            const [r, g, b] = evalPolyMsdf(shape, emX, emY);
            if (r > maxR) {
              maxR = r;
            }
            if (g > maxG) {
              maxG = g;
            }
            if (b > maxB) {
              maxB = b;
            }
          }
        }

        const px = cellX + lx;
        const off = (py * width + px) * 4;
        pixels[off] = Math.round(clamp(0.5 + maxR / rangeEm, 0, 1) * 255);
        pixels[off + 1] = Math.round(clamp(0.5 + maxG / rangeEm, 0, 1) * 255);
        pixels[off + 2] = Math.round(clamp(0.5 + maxB / rangeEm, 0, 1) * 255);
        pixels[off + 3] = 255;
      }
    }

    const padEm = padPx / scalePxPerEm;
    glyphs.push({
      codepoint,
      char: ch,
      advance: Number(def.advance.toFixed(4)),
      planeBounds: {
        left: Number((emMinX - padEm).toFixed(4)),
        bottom: Number((emMinY - padEm).toFixed(4)),
        right: Number((emMinX + emSpan + padEm).toFixed(4)),
        top: Number((emMinY + emSpan + padEm).toFixed(4)),
      },
      atlasBounds: {
        left: cellX,
        bottom: cellY,
        right: cellX + GLYPH_CELL_SIZE,
        top: cellY + GLYPH_CELL_SIZE,
      },
    });
  }

  const metrics = {
    version: 1,
    fontFamily: "WowMapGeometricMSDF",
    atlas: {
      width,
      height,
      distanceRange: GLYPH_DISTANCE_RANGE,
      size: GLYPH_NOMINAL_SIZE,
    },
    metrics: {
      lineHeight: 1.2,
      ascender: 0.92,
      descender: -0.24,
    },
    glyphs,
  };

  return { pixels, metrics };
}

/**
 * Signed distance to a line segment in 2D.
 *
 * @param px - Sample X.
 * @param py - Sample Y.
 * @param ax - Segment start X.
 * @param ay - Segment start Y.
 * @param bx - Segment end X.
 * @param by - Segment end Y.
 * @returns Unsigned distance to the segment.
 */
function distSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 1e-8 ? clamp(((px - ax) * vx + (py - ay) * vy) / lenSq, 0, 1) : 0;
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

/**
 * Signed distance to an axis-aligned rounded box centered at `(cx, cy)`.
 *
 * @param px - Sample X.
 * @param py - Sample Y.
 * @param cx - Box center X.
 * @param cy - Box center Y.
 * @param hx - Half width.
 * @param hy - Half height.
 * @param r - Corner radius.
 * @returns Signed distance (negative inside).
 */
function sdRoundBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - hx + r;
  const qy = Math.abs(py - cy) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Returns the badge fill color `[r, g, b]` in `0..255` for a named icon sprite.
 *
 * @param name - Semantic icon sprite name.
 * @returns RGB color tuple.
 */
function iconPalette(name) {
  switch (name) {
    case "vendor":
      return [214, 158, 46];
    case "repair":
      return [96, 134, 178];
    case "innkeeper":
      return [209, 122, 56];
    case "banker":
      return [224, 178, 52];
    case "auctioneer":
      return [186, 128, 46];
    case "stable":
      return [142, 102, 68];
    case "class_trainer":
      return [84, 118, 204];
    case "prof_trainer":
      return [62, 158, 112];
    case "spirit":
      return [112, 198, 224];
    case "mailbox":
      return [78, 148, 212];
    case "barber":
      return [196, 86, 118];
    case "transmogrifier":
      return [156, 88, 214];
    case "flight_master":
      return [64, 168, 156];
    case "flight_alliance":
      return [48, 106, 212];
    case "flight_horde":
      return [198, 52, 56];
    case "flight_neutral":
      return [212, 168, 56];
    case "transport":
      return [88, 162, 186];
    case "zeppelin":
      return [184, 78, 62];
    case "boat":
      return [54, 134, 196];
    case "tram":
      return [198, 146, 52];
    case "portal":
      return [138, 76, 224];
    case "user":
      return [46, 204, 182];
    default:
      return [112, 126, 146];
  }
}

/**
 * Evaluates a crisp geometric foreground symbol SDF in normalized `[-1, 1]` cell coordinates (negative = inside).
 *
 * @param name - Semantic icon sprite name.
 * @param x - Normalized X in `[-1, 1]`.
 * @param y - Normalized Y in `[-1, 1]` (y down).
 * @returns Signed distance to the foreground symbol.
 */
function iconSymbolSdf(name, x, y) {
  switch (name) {
    case "vendor":
      return Math.min(Math.abs(Math.hypot(x, y) - 0.34) - 0.06, sdRoundBox(x, y, 0, 0, 0.07, 0.22, 0.02));
    case "repair":
      return Math.min(
        distSegment(x, y, -0.32, 0.32, 0.26, -0.26) - 0.08,
        Math.abs(Math.hypot(x - 0.22, y + 0.22) - 0.16) - 0.05,
      );
    case "innkeeper":
      return Math.min(
        sdRoundBox(x, y, 0, 0.14, 0.28, 0.22, 0.03),
        distSegment(x, y, -0.38, -0.02, 0, -0.38) - 0.065,
        distSegment(x, y, 0.38, -0.02, 0, -0.38) - 0.065,
      );
    case "banker":
      return Math.min(
        sdRoundBox(x, y, 0, -0.24, 0.36, 0.07, 0.02),
        sdRoundBox(x, y, 0, 0.3, 0.38, 0.07, 0.02),
        sdRoundBox(x, y, -0.22, 0.04, 0.06, 0.22, 0.01),
        sdRoundBox(x, y, 0, 0.04, 0.06, 0.22, 0.01),
        sdRoundBox(x, y, 0.22, 0.04, 0.06, 0.22, 0.01),
      );
    case "auctioneer":
      return Math.min(
        distSegment(x, y, -0.32, 0.32, 0.16, -0.16) - 0.065,
        distSegment(x, y, -0.04, -0.36, 0.34, 0.02) - 0.1,
      );
    case "stable":
      return Math.max(Math.abs(Math.hypot(x, y - 0.02) - 0.32) - 0.08, -(y - 0.26));
    case "class_trainer":
      return Math.min(
        distSegment(x, y, -0.3, 0.32, 0.3, -0.32) - 0.065,
        distSegment(x, y, -0.26, 0.04, -0.02, 0.28) - 0.06,
      );
    case "prof_trainer":
      return Math.min(
        Math.abs(Math.hypot(x, y) - 0.26) - 0.07,
        sdRoundBox(x, y, 0, 0, 0.42, 0.07, 0.02),
        sdRoundBox(x, y, 0, 0, 0.07, 0.42, 0.02),
      );
    case "spirit":
      return Math.min(
        Math.abs(Math.hypot(x, y + 0.24) - 0.14) - 0.05,
        distSegment(x, y, -0.34, 0.04, 0, 0.32) - 0.06,
        distSegment(x, y, 0.34, 0.04, 0, 0.32) - 0.06,
      );
    case "mailbox":
      return Math.min(
        Math.abs(sdRoundBox(x, y, 0, 0, 0.36, 0.24, 0.03)) - 0.05,
        distSegment(x, y, -0.34, -0.2, 0, 0.06) - 0.05,
        distSegment(x, y, 0.34, -0.2, 0, 0.06) - 0.05,
      );
    case "barber":
      return Math.min(
        distSegment(x, y, -0.26, -0.3, 0.26, 0.3) - 0.055,
        distSegment(x, y, 0.26, -0.3, -0.26, 0.3) - 0.055,
        Math.abs(Math.hypot(x - 0.2, y - 0.28) - 0.1) - 0.04,
      );
    case "transmogrifier":
      return Math.min(
        distSegment(x, y, 0, -0.38, 0, 0.38) - 0.055,
        distSegment(x, y, -0.38, 0, 0.38, 0) - 0.055,
        distSegment(x, y, -0.24, -0.24, 0.24, 0.24) - 0.045,
        distSegment(x, y, 0.24, -0.24, -0.24, 0.24) - 0.045,
      );
    case "flight_master":
    case "flight_alliance":
    case "flight_horde":
    case "flight_neutral":
      return Math.min(
        distSegment(x, y, -0.38, -0.1, 0, -0.32) - 0.07,
        distSegment(x, y, 0.38, -0.1, 0, -0.32) - 0.07,
        distSegment(x, y, -0.28, 0.14, 0, -0.06) - 0.065,
        distSegment(x, y, 0.28, 0.14, 0, -0.06) - 0.065,
        distSegment(x, y, 0, -0.3, 0, 0.34) - 0.065,
      );
    case "zeppelin":
      return Math.min(Math.hypot(x * 0.72, y * 1.35) - 0.32, sdRoundBox(x, y, 0, 0.3, 0.14, 0.07, 0.02));
    case "boat":
      return Math.min(
        distSegment(x, y, -0.34, 0.16, 0.34, 0.16) - 0.08,
        distSegment(x, y, 0, -0.36, 0, 0.16) - 0.055,
        distSegment(x, y, 0, -0.34, 0.28, 0.04) - 0.055,
      );
    case "tram":
      return Math.min(sdRoundBox(x, y, 0, -0.04, 0.28, 0.28, 0.06), distSegment(x, y, -0.22, 0.34, 0.22, 0.34) - 0.05);
    case "portal":
      return Math.min(Math.abs(Math.hypot(x, y) - 0.34) - 0.06, Math.abs(Math.hypot(x, y) - 0.16) - 0.05);
    case "transport":
      return Math.min(Math.abs(Math.hypot(x, y) - 0.34) - 0.055, distSegment(x, y, -0.22, 0.22, 0.22, -0.22) - 0.065);
    case "user":
      return Math.min(Math.hypot(x, y) - 0.22, Math.abs(Math.hypot(x, y) - 0.38) - 0.055);
    default:
      return Math.hypot(x, y) - 0.22;
  }
}

/**
 * Generates the 512x512 RGBA8 icon atlas pixels and version 1 `index.json` object.
 *
 * @returns Object with `pixels` (`Uint8Array`) and `index` (JSON-serializable object).
 */
function buildIconAtlas() {
  const width = ICON_ATLAS_SIZE;
  const height = ICON_ATLAS_SIZE;
  const pixels = new Uint8Array(width * height * 4);
  const sprites = {};

  for (let i = 0; i < ICON_NAMES.length; i++) {
    const name = ICON_NAMES[i];
    const col = i % ICON_GRID_COLS;
    const row = Math.floor(i / ICON_GRID_COLS);
    const cellX = col * ICON_CELL_SIZE;
    const cellY = row * ICON_CELL_SIZE;
    const [br, bg, bb] = iconPalette(name);

    sprites[name] = {
      x: cellX,
      y: cellY,
      w: ICON_CELL_SIZE,
      h: ICON_CELL_SIZE,
      anchorX: 0.5,
      anchorY: 0.5,
    };

    for (let ly = 0; ly < ICON_CELL_SIZE; ly++) {
      const ny = ((ly + 0.5) / ICON_CELL_SIZE) * 2 - 1;
      const py = cellY + ly;
      for (let lx = 0; lx < ICON_CELL_SIZE; lx++) {
        const nx = ((lx + 0.5) / ICON_CELL_SIZE) * 2 - 1;
        const px = cellX + lx;
        const r = Math.hypot(nx, ny);

        // Outer badge disc with dark rim, bright inner ring, and crisp foreground symbol.
        const aa = 2.0 / ICON_CELL_SIZE;
        const badgeAlpha = 1 - smoothstep(0.84 - aa, 0.84 + aa, r);
        if (badgeAlpha <= 0) {
          continue;
        }
        const innerMask = 1 - smoothstep(0.74 - aa, 0.74 + aa, r);
        const rimHighlight = (1 - smoothstep(0.74 - aa, 0.74 + aa, r)) * smoothstep(0.66 - aa, 0.66 + aa, r);
        const symDist = iconSymbolSdf(name, nx, ny);
        const symMask = 1 - smoothstep(-aa, aa, symDist);

        // Subtle vertical gradient inside badge.
        const shade = 1.08 - ny * 0.16;
        let cr = 20 * (1 - innerMask) + clamp(br * shade, 0, 255) * innerMask;
        let cg = 22 * (1 - innerMask) + clamp(bg * shade, 0, 255) * innerMask;
        let cb = 28 * (1 - innerMask) + clamp(bb * shade, 0, 255) * innerMask;

        cr = cr * (1 - rimHighlight * 0.35) + 255 * (rimHighlight * 0.35);
        cg = cg * (1 - rimHighlight * 0.35) + 255 * (rimHighlight * 0.35);
        cb = cb * (1 - rimHighlight * 0.35) + 255 * (rimHighlight * 0.35);

        cr = cr * (1 - symMask) + 250 * symMask;
        cg = cg * (1 - symMask) + 248 * symMask;
        cb = cb * (1 - symMask) + 240 * symMask;

        const off = (py * width + px) * 4;
        pixels[off] = Math.round(clamp(cr, 0, 255));
        pixels[off + 1] = Math.round(clamp(cg, 0, 255));
        pixels[off + 2] = Math.round(clamp(cb, 0, 255));
        pixels[off + 3] = Math.round(clamp(badgeAlpha * 255, 0, 255));
      }
    }
  }

  const index = {
    version: 1,
    atlas: {
      width,
      height,
      file: "icons.ktx2",
    },
    sprites,
  };

  return { pixels, index };
}

/** Precomputed IEEE 802.3 CRC32 lookup table for PNG chunks. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * Computes CRC32 over a byte buffer.
 *
 * @param buf - Input bytes.
 * @returns Unsigned 32-bit CRC.
 */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Encodes one PNG chunk (`length + type + data + crc`).
 *
 * @param type - 4-character ASCII chunk type.
 * @param data - Chunk payload bytes.
 * @returns Encoded chunk buffer.
 */
function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

/**
 * Encodes an RGBA8 image into a deterministic PNG buffer.
 *
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @param rgba - RGBA8 pixels (`width * height * 4` bytes).
 * @returns Encoded PNG bytes.
 */
function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0; // filter None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (1 + stride) + 1);
  }
  const compressed = deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Builds a minimal valid KTX2 Data Format Descriptor (DFD) for `VK_FORMAT_R8G8B8A8_UNORM`.
 *
 * @returns 92-byte DFD buffer.
 */
function buildRgba8Dfd() {
  // 4-byte totalSize + 24-byte basic header + 4 * 16-byte sample descriptors = 92 bytes.
  const dfd = Buffer.alloc(92);
  dfd.writeUInt32LE(92, 0); // totalSize
  dfd.writeUInt16LE(0, 4); // vendorId (Khronos)
  dfd.writeUInt16LE(0, 6); // descriptorType (BASICFORMAT)
  dfd.writeUInt16LE(2, 8); // versionNumber
  dfd.writeUInt16LE(88, 10); // descriptorBlockSize
  dfd[12] = 1; // colorModel = RGBSDA
  dfd[13] = 1; // colorPrimaries = BT709
  dfd[14] = 1; // transferFunction = LINEAR
  dfd[15] = 0; // flags = ALPHA_STRAIGHT
  // texelBlockDimension 0..3 (stored as dim - 1 -> 0,0,0,0 for 1x1x1x1)
  dfd[20] = 4; // bytesPlane0 = 4 bytes per texel
  for (let ch = 0; ch < 4; ch++) {
    const off = 28 + ch * 16;
    dfd.writeUInt16LE(ch * 8, off); // bitOffset
    dfd[off + 2] = 7; // bitLength - 1 (8 bits)
    // channelType: 0=R, 1=G, 2=B, 15=A
    dfd[off + 3] = ch === 3 ? 15 : ch;
    dfd.writeUInt32LE(0, off + 8); // sampleLower
    dfd.writeUInt32LE(255, off + 12); // sampleUpper
  }
  return dfd;
}

/**
 * Encodes an RGBA8 2D texture into a valid KTX2 v2 container (`vkFormat = 37`, ZLIB supercompression scheme `3`).
 *
 * @param width - Texture width in texels.
 * @param height - Texture height in texels.
 * @param rgba - RGBA8 texels (`width * height * 4` bytes).
 * @returns Valid KTX2 v2 file buffer.
 */
function encodeKtx2RgbaZlib(width, height, rgba) {
  const headerSize = 80;
  const levelIndexSize = 24;
  const dfd = buildRgba8Dfd();

  // Key-value data: "KTXwriter\0wow-map build-ui-atlases\0"
  const kvPayload = Buffer.from("KTXwriter\0wow-map build-ui-atlases\0", "utf8");
  const kvPad = (4 - (kvPayload.length % 4)) % 4;
  const kvd = Buffer.alloc(4 + kvPayload.length + kvPad);
  kvd.writeUInt32LE(kvPayload.length, 0);
  kvPayload.copy(kvd, 4);

  const levelData = deflateSync(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), { level: 9 });

  const dfdOffset = headerSize + levelIndexSize;
  const kvdOffset = dfdOffset + dfd.length;
  const levelOffset = kvdOffset + kvd.length;
  const totalSize = levelOffset + levelData.length;

  const out = Buffer.alloc(totalSize);
  // 12-byte KTX 2.0 identifier.
  Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out, 0);
  out.writeUInt32LE(37, 12); // vkFormat = VK_FORMAT_R8G8B8A8_UNORM
  out.writeUInt32LE(1, 16); // typeSize = 1
  out.writeUInt32LE(width, 20); // pixelWidth
  out.writeUInt32LE(height, 24); // pixelHeight
  out.writeUInt32LE(0, 28); // pixelDepth
  out.writeUInt32LE(0, 32); // layerCount (0 = non-array 2D)
  out.writeUInt32LE(1, 36); // faceCount
  out.writeUInt32LE(1, 40); // levelCount
  out.writeUInt32LE(3, 44); // supercompressionScheme = ZLIB
  out.writeUInt32LE(dfdOffset, 48); // dfdByteOffset
  out.writeUInt32LE(dfd.length, 52); // dfdByteLength
  out.writeUInt32LE(kvdOffset, 56); // kvdByteOffset
  out.writeUInt32LE(kvd.length, 60); // kvdByteLength
  out.writeBigUInt64LE(0n, 64); // sgdByteOffset
  out.writeBigUInt64LE(0n, 72); // sgdByteLength

  // Level 0 index entry.
  out.writeBigUInt64LE(BigInt(levelOffset), 80);
  out.writeBigUInt64LE(BigInt(levelData.length), 88);
  out.writeBigUInt64LE(BigInt(rgba.byteLength), 96);

  dfd.copy(out, dfdOffset);
  kvd.copy(out, kvdOffset);
  levelData.copy(out, levelOffset);
  return out;
}

/**
 * Main entrypoint: generates glyph and icon atlases into the `--out` directory.
 *
 * @throws {Error} When CLI arguments are invalid or filesystem writes fail.
 */
function main() {
  const outDir = parseArgs(argv.slice(2));
  const glyphsDir = join(outDir, "glyphs");
  const iconsDir = join(outDir, "icons");
  mkdirSync(glyphsDir, { recursive: true });
  mkdirSync(iconsDir, { recursive: true });

  const { pixels: glyphPixels, metrics } = buildGlyphAtlas();
  const glyphPng = encodePngRgba(GLYPH_ATLAS_SIZE, GLYPH_ATLAS_SIZE, glyphPixels);
  writeFileSync(join(glyphsDir, "glyphs.png"), glyphPng);
  writeFileSync(join(glyphsDir, "metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`, "utf8");

  const { pixels: iconPixels, index } = buildIconAtlas();
  const iconKtx2 = encodeKtx2RgbaZlib(ICON_ATLAS_SIZE, ICON_ATLAS_SIZE, iconPixels);
  writeFileSync(join(iconsDir, "icons.ktx2"), iconKtx2);
  writeFileSync(join(iconsDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`, "utf8");

  console.log(
    `Generated UI atlases in ${outDir}: glyphs.png (${glyphPng.length} B, ${metrics.glyphs.length} glyphs), ` +
      `icons.ktx2 (${iconKtx2.length} B, ${ICON_NAMES.length} sprites)`,
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exit(1);
}
