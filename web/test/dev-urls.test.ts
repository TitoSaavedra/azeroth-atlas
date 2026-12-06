import { describe, expect, it } from "vitest";
import { devUrl, devUrlEntries } from "../src/map/dev-urls";

describe("devUrlEntries", () => {
  it("builds every local development URL for the current host", () => {
    const entries = devUrlEntries("127.0.0.1");
    expect(entries.map((entry) => entry.id)).toEqual(["app", "dev", "logs", "api", "spike", "foliage"]);
    expect(entries.find((entry) => entry.id === "app")?.url).toBe("http://127.0.0.1:3100/");
    expect(entries.find((entry) => entry.id === "logs")?.url).toBe("http://127.0.0.1:5175/");
    expect(entries.find((entry) => entry.id === "api")?.url).toBe("http://127.0.0.1:3102/api/health");
    expect(entries.find((entry) => entry.id === "spike")?.url).toBe("http://127.0.0.1:5173/spike/impostor.html");
    expect(entries.find((entry) => entry.id === "foliage")?.url).toBe(
      "http://127.0.0.1:3100/tiles/foliage/index.json",
    );
  });

  it("keeps the same ports on another host", () => {
    const entries = devUrlEntries("192.168.1.20");
    expect(entries.every((entry) => entry.url.startsWith("http://192.168.1.20:"))).toBe(true);
    expect(devUrl("192.168.1.20", 3100)).toBe("http://192.168.1.20:3100/");
  });
});
