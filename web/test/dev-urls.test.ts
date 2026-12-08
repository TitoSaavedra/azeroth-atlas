import { describe, expect, it } from "vitest";
import { devUrl, devUrlEntries } from "../src/map/dev-urls";

describe("devUrlEntries", () => {
  it("lists every browsable local URL in menu order", () => {
    const entries = devUrlEntries("127.0.0.1");
    expect(entries.map((entry) => entry.id)).toEqual([
      "app",
      "dev",
      "logs",
      "api",
      "annotations",
      "spike",
      "foliage",
      "buildings",
    ]);
  });

  it("builds the absolute URL of each entry for the current host", () => {
    const urls = Object.fromEntries(devUrlEntries("127.0.0.1").map((entry) => [entry.id, entry.url]));
    expect(urls).toEqual({
      app: "http://127.0.0.1:3100/",
      dev: "http://127.0.0.1:5173/",
      logs: "http://127.0.0.1:5175/",
      api: "http://127.0.0.1:3102/api/health",
      annotations: "http://127.0.0.1:3102/api/annotations?status=open",
      spike: "http://127.0.0.1:5173/spike/impostor.html",
      foliage: "http://127.0.0.1:3100/tiles/foliage/index.json",
      buildings: "http://127.0.0.1:3100/tiles/3d/index.json",
    });
  });

  it("keeps each entry's port and path consistent with its URL", () => {
    for (const entry of devUrlEntries("127.0.0.1")) {
      expect(entry.url).toBe(devUrl("127.0.0.1", entry.port, entry.path));
    }
  });

  it("uses unique ids and label keys", () => {
    const entries = devUrlEntries("127.0.0.1");
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    expect(new Set(entries.map((entry) => entry.labelKey)).size).toBe(entries.length);
  });

  it("keeps the same ports on another host", () => {
    const entries = devUrlEntries("192.168.1.20");
    expect(entries.every((entry) => entry.url.startsWith("http://192.168.1.20:"))).toBe(true);
    expect(devUrl("192.168.1.20", 3100)).toBe("http://192.168.1.20:3100/");
  });
});
