import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BundleCheckError,
  MANIFEST_RELATIVE_PATH,
  ROUTE_CHUNK_BUDGET_BYTES,
  ROUTE_PANEL_SRC,
  buildReport,
  formatTable,
  main,
  routeChunkKeys,
} from "../../../scripts/bundle-size.mjs";

const tempDirs = [];

/**
 * Create a synthetic dist directory with a Vite manifest and JavaScript chunk files.
 *
 * @param manifest - Manifest object to write to `.vite/manifest.json`.
 * @param files - Map of relative file path to Buffer or string content.
 * @returns Path to the temporary dist directory.
 */
function createSyntheticDist(manifest, files) {
  const dir = mkdtempSync(join(tmpdir(), "wowmap-bundle-size-"));
  tempDirs.push(dir);
  const manifestPath = join(dir, MANIFEST_RELATIVE_PATH);
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(dir, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("bundle-size route chunk gate", () => {
  it("follows static imports transitively from RoutePanel.svelte and excludes shell keys", () => {
    const manifest = {
      "index.html": {
        file: "assets/index.js",
        isEntry: true,
        imports: ["_shared-shell.js"],
        dynamicImports: [ROUTE_PANEL_SRC],
      },
      "_shared-shell.js": {
        file: "assets/shared-shell.js",
      },
      [ROUTE_PANEL_SRC]: {
        file: "assets/RoutePanel.js",
        src: ROUTE_PANEL_SRC,
        isDynamicEntry: true,
        imports: ["_shared-shell.js", "_route-helper.js"],
      },
      "_route-helper.js": {
        file: "assets/route-helper.js",
        imports: ["_route-leaf.js"],
      },
      "_route-leaf.js": {
        file: "assets/route-leaf.js",
      },
      "src/lib/components/OptionsPanel.svelte": {
        file: "assets/OptionsPanel.js",
        src: "src/lib/components/OptionsPanel.svelte",
        isDynamicEntry: true,
      },
    };

    const keys = routeChunkKeys(manifest);
    expect([...keys].sort()).toEqual(["_route-helper.js", "_route-leaf.js", ROUTE_PANEL_SRC].sort());
    expect(keys.has("_shared-shell.js")).toBe(false);
    expect(keys.has("index.html")).toBe(false);
    expect(keys.has("src/lib/components/OptionsPanel.svelte")).toBe(false);
  });

  it("fails with the exact missing-chunk message when no manifest key matches RoutePanel.svelte", () => {
    const manifest = {
      "index.html": {
        file: "assets/index.js",
        isEntry: true,
      },
    };

    expect(() => routeChunkKeys(manifest)).toThrow(BundleCheckError);
    expect(() => routeChunkKeys(manifest)).toThrow(`route chunk not found: ${ROUTE_PANEL_SRC}`);
  });

  it("fails naming the chunk when the route chunk exceeds 30 KB gzip", () => {
    const manifest = {
      "index.html": {
        file: "assets/index.js",
        isEntry: true,
      },
      [ROUTE_PANEL_SRC]: {
        file: "assets/RoutePanel-oversized.js",
        src: ROUTE_PANEL_SRC,
        isDynamicEntry: true,
      },
    };
    // 31 KB of incompressible random bytes guarantees gzipBytes > 30 KB.
    const oversizedPayload = randomBytes(31 * 1024);
    const distDir = createSyntheticDist(manifest, {
      "assets/index.js": "console.log('shell');",
      "assets/RoutePanel-oversized.js": oversizedPayload,
    });

    const report = buildReport(distDir);
    expect(report.route.budgetBytes).toBe(ROUTE_CHUNK_BUDGET_BYTES);
    expect(report.route.gzipBytes).toBeGreaterThan(ROUTE_CHUNK_BUDGET_BYTES);
    expect(report.route.ok).toBe(false);
    expect(report.ok).toBe(false);

    expect(() => main(["--dist", distDir])).toThrow(BundleCheckError);
    expect(() => main(["--dist", distDir])).toThrow("assets/RoutePanel-oversized.js");
  });

  it("passes and prints the route chunk total when both shell and route chunk are within budget", () => {
    const manifest = {
      "index.html": {
        file: "assets/index.js",
        isEntry: true,
      },
      [ROUTE_PANEL_SRC]: {
        file: "assets/RoutePanel-ok.js",
        src: ROUTE_PANEL_SRC,
        isDynamicEntry: true,
      },
    };
    const distDir = createSyntheticDist(manifest, {
      "assets/index.js": "console.log('shell');",
      "assets/RoutePanel-ok.js": "export default function RoutePanel() {}",
    });

    const report = buildReport(distDir);
    expect(report.ok).toBe(true);
    expect(report.route.ok).toBe(true);
    expect(report.route.keys).toEqual([ROUTE_PANEL_SRC]);

    const table = formatTable(report);
    expect(table).toContain("Route chunk total:");
    expect(table).toContain("PASS");
    expect(main(["--dist", distDir])).toBe(0);
  });
});
