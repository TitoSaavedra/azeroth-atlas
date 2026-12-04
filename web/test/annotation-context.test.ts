import { describe, expect, it } from "vitest";
import type { MapDto } from "../src/api/types";
import { buildAnnotationContext, getBuildGitInfo } from "../src/map/annotation-context";

const azerothDto: MapDto = {
  id: 0,
  internalName: "azeroth",
  build: "1.15.7.60000",
  minZoom: 0,
  maxZoom: 7,
  tileSize: 512,
  adtMinX: 23,
  adtMaxX: 45,
  adtMinY: 20,
  adtMaxY: 61,
  worldX: 56,
  worldY: 23,
  importedAt: "2026-12-04T10:00:00.000Z",
};

const unplacedDto: MapDto = {
  id: 530,
  internalName: "expansion01",
  build: "2.5.4.44171",
  minZoom: null,
  maxZoom: null,
  tileSize: null,
  adtMinX: null,
  adtMaxX: null,
  adtMinY: null,
  adtMaxY: null,
  worldX: null,
  worldY: null,
  importedAt: "2026-12-04T10:05:00.000Z",
};

describe("getBuildGitInfo", () => {
  it("returns non-empty gitCommit and gitBranch strings", () => {
    const git = getBuildGitInfo();
    expect(typeof git.gitCommit).toBe("string");
    expect(typeof git.gitBranch).toBe("string");
    expect(git.gitCommit.length).toBeGreaterThan(0);
    expect(git.gitBranch.length).toBeGreaterThan(0);
  });
});

describe("buildAnnotationContext", () => {
  it("assembles underneath, camera, layers, build, and client matching spec-delta", () => {
    const context = buildAnnotationContext({
      toolType: "rect",
      bboxWorld: [79.1, 43.2, 79.4, 43.4],
      sizeAdt: 128,
      worldImportedAtMs: 1764840000000,
      maps: [azerothDto, unplacedDto],
      camera: {
        center: [43.5, 48.2],
        zoom: 6.4,
        bearing: 0,
        pitch: 0,
        mode: "2d",
      },
      layers: {
        waterAnimation: true,
        gridOverlay: true,
        buildings: true,
        language: "en",
      },
      git: {
        gitCommit: "abc1234",
        gitBranch: "main",
      },
      client: {
        userAgent: "Mozilla/5.0 Test",
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 2,
      },
    });

    expect(context.underneath.maps).toEqual([
      {
        id: 0,
        internalName: "azeroth",
        adts: ["23_20"],
      },
    ]);
    expect(context.underneath.chunks.length).toBeGreaterThan(0);
    expect(context.underneath.z8Tiles).toEqual(["8/158/86"]);

    expect(context.camera).toEqual({
      center: [43.5, 48.2],
      zoom: 6.4,
      bearing: 0,
      pitch: 0,
      mode: "2d",
    });

    expect(context.layers).toEqual({
      waterAnimation: true,
      gridOverlay: true,
      buildings: true,
      language: "en",
    });

    expect(context.build).toEqual({
      gitCommit: "abc1234",
      gitBranch: "main",
      worldImportedAtMs: 1764840000000,
      maps: [
        {
          id: 0,
          internalName: "azeroth",
          build: "1.15.7.60000",
          importedAtMs: Date.parse("2026-12-04T10:00:00.000Z"),
        },
        {
          id: 530,
          internalName: "expansion01",
          build: "2.5.4.44171",
          importedAtMs: Date.parse("2026-12-04T10:05:00.000Z"),
        },
      ],
    });

    expect(context.client).toEqual({
      userAgent: "Mozilla/5.0 Test",
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 2,
    });
  });

  it("provides safe defaults for client and build git info when omitted in Node", () => {
    const context = buildAnnotationContext({
      toolType: "pin",
      bboxWorld: [64, 64, 64, 64],
      sizeAdt: 128,
      worldImportedAtMs: null,
      maps: [],
      camera: {
        center: [0, 0],
        zoom: 2,
        bearing: 0,
        pitch: 0,
        mode: "2d",
      },
      layers: {
        waterAnimation: false,
        gridOverlay: false,
        language: "es",
      },
    });

    expect(context.build.worldImportedAtMs).toBeNull();
    expect(context.build.gitCommit.length).toBeGreaterThan(0);
    expect(context.build.gitBranch.length).toBeGreaterThan(0);
    expect(context.client.viewport.width).toBeGreaterThanOrEqual(0);
    expect(context.client.viewport.height).toBeGreaterThanOrEqual(0);
    expect(context.client.devicePixelRatio).toBeGreaterThan(0);
  });
});
