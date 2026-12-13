import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";

const BASE = { DATABASE_URL: "postgres://example.test/db" };

describe("loadConfig ROUTER_URL", () => {
  it("defaults to the local router port", () => {
    expect(loadConfig(BASE).routerUrl).toBe("http://127.0.0.1:3103");
  });

  it("accepts an http origin and strips a trailing slash", () => {
    expect(loadConfig({ ...BASE, ROUTER_URL: "http://router:3103" }).routerUrl).toBe("http://router:3103");
    expect(loadConfig({ ...BASE, ROUTER_URL: "http://router:3103/" }).routerUrl).toBe("http://router:3103");
  });

  it.each([
    ["a path", "http://router:3103/v1"],
    ["a query", "http://router:3103?x=1"],
    ["a query after a slash", "http://router:3103/?x=1"],
    ["a fragment", "http://router:3103/#top"],
    ["credentials", "http://user:pw@router:3103"],
    ["a user without password", "http://user@router:3103"],
    ["https", "https://router:3103"],
    ["a non-URL", "not a url"],
    ["an empty string", ""],
  ])("rejects %s", (_label, value) => {
    expect(() => loadConfig({ ...BASE, ROUTER_URL: value })).toThrow(/ROUTER_URL/);
  });
});
