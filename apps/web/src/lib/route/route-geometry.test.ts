import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { LegMode, RouteResponseDto } from "@wowmap/api-client";
import type { RouteMode } from "../engine-bridge";
import routeEn from "../i18n/route.en.json";
import { toOverlayInput } from "./route-geometry";

/** Compile-time mutual assignability check (`A` equals `B`). */
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compile-time proof that `LegMode` (part 04) equals `RouteMode` (engine). */
const _legModeEqualsRouteMode: Equals<LegMode, RouteMode> = true;

/** Absolute path to the golden route fixtures directory. */
const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../../api/test/fixtures/route");

/**
 * Load every 200 route response fixture from `api/test/fixtures/route/`.
 *
 * Excludes request fixtures (`request-p1-*`, `request-i1-*`) and error fixtures (`error-*`).
 *
 * @returns Array of `{ name, body }` pairs sorted by file name.
 */
function loadSuccessFixtures(): readonly { readonly name: string; readonly body: RouteResponseDto }[] {
  const entries = readdirSync(FIXTURES_DIR)
    .filter(
      (name) =>
        name.endsWith(".json") &&
        !name.startsWith("request-p1-") &&
        !name.startsWith("request-i1-") &&
        !name.startsWith("error-"),
    )
    .sort();
  return entries.map((name) => ({
    name,
    body: JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8")) as RouteResponseDto,
  }));
}

describe("toOverlayInput", () => {
  const fixtures = loadSuccessFixtures();

  it("loads at least one golden 200 route fixture and proves LegMode === RouteMode", () => {
    expect(fixtures.length).toBeGreaterThan(0);
    expect(_legModeEqualsRouteMode).toBe(true);
  });

  it("maps every variant of every 200 fixture to matching overlay legs, Float64Array pieces, stops and highlightRanges", () => {
    let sawSameAs = false;
    let sawHighlightRange = false;
    let sawStub = false;

    for (const { name, body } of fixtures) {
      for (const variant of body.variants) {
        const overlay = toOverlayInput(body, variant.kind);
        expect(overlay, `${name} variant ${variant.kind}`).not.toBeNull();
        if (overlay === null) {
          continue;
        }

        // Stops match input/snapped/stub.
        expect(overlay.stops).toHaveLength(body.stops.length);
        for (let i = 0; i < body.stops.length; i += 1) {
          const src = body.stops[i];
          const dst = overlay.stops[i];
          if (src === undefined || dst === undefined) {
            throw new Error(`missing stop at index ${String(i)}`);
          }
          expect(dst.mapId).toBe(src.input.mapId);
          expect(dst.requested).toEqual({ x: src.input.x, y: src.input.y, z: src.input.z });
          expect(dst.snapped).toEqual({ x: src.snapped.x, y: src.snapped.y, z: src.snapped.z });
          expect(dst.stub).toBe(src.stub !== null);
          if (src.stub !== null) {
            sawStub = true;
          }
        }

        // Legs match either the variant's own legs or the referenced sameAs variant's legs.
        const sourceVariant =
          variant.sameAs === null ? variant : body.variants.find((candidate) => candidate.kind === variant.sameAs);
        if (variant.sameAs !== null) {
          sawSameAs = true;
        }
        expect(sourceVariant, `${name} sameAs target for ${variant.kind}`).toBeDefined();
        if (sourceVariant === undefined) {
          continue;
        }
        const expectedLegs = sourceVariant.legs;
        expect(overlay.legs).toHaveLength(expectedLegs.length);

        for (let j = 0; j < expectedLegs.length; j += 1) {
          const srcLeg = expectedLegs[j];
          const dstLeg = overlay.legs[j];
          if (srcLeg === undefined || dstLeg === undefined) {
            throw new Error(`missing leg at index ${String(j)}`);
          }
          expect(dstLeg.mode).toBe(srcLeg.mode);
          expect(dstLeg.geometry).toBe(srcLeg.geometry);
          expect(dstLeg.pieces).toHaveLength(srcLeg.polyline3d.length);
          for (let p = 0; p < srcLeg.polyline3d.length; p += 1) {
            const srcPiece = srcLeg.polyline3d[p];
            const dstPiece = dstLeg.pieces[p];
            if (srcPiece === undefined || dstPiece === undefined) {
              throw new Error(`missing piece at index ${String(p)}`);
            }
            expect(dstPiece.mapId).toBe(srcPiece.mapId);
            expect(dstPiece.points).toBeInstanceOf(Float64Array);
            expect(Array.from(dstPiece.points)).toEqual(srcPiece.coords);
          }

          const expectedRanges: { readonly from: number; readonly to: number }[] = [];
          for (const w of srcLeg.warnings) {
            if (w.fromIndex !== null && w.toIndex !== null) {
              expectedRanges.push({ from: w.fromIndex, to: w.toIndex });
            }
          }
          if (expectedRanges.length > 0) {
            sawHighlightRange = true;
          }
          expect(dstLeg.highlightRanges).toEqual(expectedRanges);
        }
      }
    }

    expect(sawSameAs).toBe(true);
    expect(sawHighlightRange).toBe(true);
    expect(sawStub).toBe(true);
  });

  it("returns null for every unavailable variant kind across fixtures and for missing or cyclic sameAs", () => {
    let checkedUnavailable = 0;
    for (const { name, body } of fixtures) {
      for (const entry of body.unavailable) {
        expect(toOverlayInput(body, entry.kind), `${name} unavailable ${entry.kind}`).toBeNull();
        checkedUnavailable += 1;
      }
    }
    expect(checkedUnavailable).toBeGreaterThan(0);

    const firstFixture = fixtures[0];
    if (firstFixture === undefined) {
      throw new Error("expected at least one fixture");
    }
    const base = firstFixture.body;
    const baseVariant = base.variants[0];
    if (baseVariant === undefined) {
      throw new Error("expected at least one variant in fixture");
    }
    const cyclic: RouteResponseDto = {
      ...base,
      variants: [
        { ...baseVariant, kind: "fastest", sameAs: "safer", legs: [] },
        { ...baseVariant, kind: "safer", sameAs: "fastest", legs: [] },
      ],
    };
    expect(toOverlayInput(cyclic, "fastest")).toBeNull();
    expect(toOverlayInput({ ...base, variants: [] }, "groundOnly")).toBeNull();
  });

  it("matches the route.mode.* catalog keys (minus unknown) to the mode set of the fixtures", () => {
    const fixtureModes = new Set<string>();
    for (const { body } of fixtures) {
      for (const variant of body.variants) {
        for (const leg of variant.legs) {
          fixtureModes.add(leg.mode);
        }
      }
    }
    const catalogModes = new Set(
      Object.keys(routeEn)
        .filter((key) => key.startsWith("route.mode.") && key !== "route.mode.unknown")
        .map((key) => key.slice("route.mode.".length)),
    );
    expect(Array.from(catalogModes).sort()).toEqual(Array.from(fixtureModes).sort());
  });
});
