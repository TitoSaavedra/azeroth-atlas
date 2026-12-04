import { describe, expect, it } from "vitest";
import type { AnnotationDto } from "../src/api/annotations";
import {
  annotationStyleFor,
  distanceToSegmentSq,
  findTopmostHitAnnotation,
  hitTestAnnotation,
  isPointInPolygon,
  type ScreenPoint,
} from "../src/map/annotation-overlay";
import type { LngLat } from "../src/map/world-geometry";

function makeAnnotation(overrides: Partial<AnnotationDto> & Pick<AnnotationDto, "id" | "toolType" | "geometry">): AnnotationDto {
  return {
    id: overrides.id,
    toolType: overrides.toolType,
    kind: overrides.kind ?? null,
    status: overrides.status ?? "open",
    body: overrides.body ?? "Note",
    geometry: overrides.geometry,
    bbox: overrides.bbox ?? { lngLat: [0, 0, 0, 0], world: [0, 0, 0, 0] },
    underneath: overrides.underneath ?? { maps: [], chunks: [], z8Tiles: [] },
    camera: overrides.camera ?? { center: [0, 0], zoom: 4, bearing: 0, pitch: 0, mode: "2d" },
    layers: overrides.layers ?? { waterAnimation: true, gridOverlay: true, language: "en" },
    build: overrides.build ?? { gitCommit: "abc1234", gitBranch: "main", worldImportedAtMs: null, maps: [] },
    client: overrides.client ?? { userAgent: "vitest", viewport: { width: 1280, height: 720 }, devicePixelRatio: 1 },
    snapshotUrl: overrides.snapshotUrl ?? null,
    replies: overrides.replies ?? [],
    createdAt: overrides.createdAt ?? "2026-12-04T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-04T00:00:00.000Z",
  };
}

const identityProject = (lngLat: LngLat): ScreenPoint => ({ x: lngLat[0], y: lngLat[1] });

describe("annotation-overlay pure helpers", () => {
  it("resolves distinct colors by kind and dimmed green for resolved", () => {
    const bug = annotationStyleFor("bug", "open", false);
    const visual = annotationStyleFor("visual", "open", false);
    const idea = annotationStyleFor("idea", "open", false);
    const question = annotationStyleFor("question", "open", false);
    const fallback = annotationStyleFor(null, "open", false);
    const resolved = annotationStyleFor("bug", "resolved", false);
    const selected = annotationStyleFor("idea", "open", true);

    expect(new Set([bug.stroke, visual.stroke, idea.stroke, question.stroke, fallback.stroke]).size).toBe(5);
    expect(resolved.stroke).toContain("63, 185, 80");
    expect(resolved.haloStroke).toBeNull();
    expect(selected.lineWidth).toBeGreaterThan(idea.lineWidth);
    expect(selected.haloStroke).not.toBeNull();
  });

  it("computes point-to-segment distance accurately including degenerate segments", () => {
    expect(distanceToSegmentSq(5, 3, 0, 0, 10, 0)).toBe(9);
    expect(distanceToSegmentSq(-3, 4, 0, 0, 10, 0)).toBe(25);
    expect(distanceToSegmentSq(3, 4, 0, 0, 0, 0)).toBe(25);
  });

  it("checks point-in-polygon via ray casting", () => {
    const square: ScreenPoint[] = [
      { x: 10, y: 10 },
      { x: 50, y: 10 },
      { x: 50, y: 50 },
      { x: 10, y: 50 },
    ];
    expect(isPointInPolygon(25, 25, square)).toBe(true);
    expect(isPointInPolygon(5, 25, square)).toBe(false);
    expect(isPointInPolygon(60, 60, square)).toBe(false);
  });

  it("hit-tests pin, arrow, rect, and polygon annotations", () => {
    const pin = makeAnnotation({
      id: "1",
      toolType: "pin",
      geometry: {
        lngLat: { type: "Point", coordinates: [100, 100] },
        world: { type: "Point", coordinates: [10, 10] },
      },
    });
    expect(hitTestAnnotation(pin, 108, 106, identityProject)).toBe(true);
    expect(hitTestAnnotation(pin, 130, 100, identityProject)).toBe(false);

    const arrow = makeAnnotation({
      id: "2",
      toolType: "arrow",
      geometry: {
        lngLat: { type: "LineString", coordinates: [[200, 200], [300, 200]] },
        world: { type: "LineString", coordinates: [[20, 20], [30, 20]] },
      },
    });
    expect(hitTestAnnotation(arrow, 250, 205, identityProject)).toBe(true);
    expect(hitTestAnnotation(arrow, 250, 225, identityProject)).toBe(false);

    const rect = makeAnnotation({
      id: "3",
      toolType: "rect",
      geometry: {
        lngLat: {
          type: "Polygon",
          coordinates: [[[400, 400], [460, 400], [460, 450], [400, 450], [400, 400]]],
        },
        world: {
          type: "Polygon",
          coordinates: [[[40, 40], [46, 40], [46, 45], [40, 45], [40, 40]]],
        },
      },
    });
    expect(hitTestAnnotation(rect, 430, 425, identityProject)).toBe(true);
    expect(hitTestAnnotation(rect, 396, 425, identityProject)).toBe(true);
    expect(hitTestAnnotation(rect, 380, 425, identityProject)).toBe(false);
  });

  it("returns the topmost (newest-first) hit annotation when shapes overlap", () => {
    const newestPin = makeAnnotation({
      id: "newest",
      toolType: "pin",
      geometry: {
        lngLat: { type: "Point", coordinates: [50, 50] },
        world: { type: "Point", coordinates: [5, 5] },
      },
    });
    const olderRect = makeAnnotation({
      id: "older",
      toolType: "rect",
      geometry: {
        lngLat: {
          type: "Polygon",
          coordinates: [[[20, 20], [80, 20], [80, 80], [20, 80], [20, 20]]],
        },
        world: {
          type: "Polygon",
          coordinates: [[[2, 2], [8, 2], [8, 8], [2, 8], [2, 2]]],
        },
      },
    });

    const hitOnPin = findTopmostHitAnnotation([newestPin, olderRect], 50, 50, identityProject);
    expect(hitOnPin?.id).toBe("newest");

    const hitOnRectOnly = findTopmostHitAnnotation([newestPin, olderRect], 25, 25, identityProject);
    expect(hitOnRectOnly?.id).toBe("older");

    const miss = findTopmostHitAnnotation([newestPin, olderRect], 200, 200, identityProject);
    expect(miss).toBeNull();
  });
});
