import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateRouteRequest, type ValidRouteRequest } from "../src/services/route-validation.js";

const FIXTURE_DIR = new URL("./fixtures/route/", import.meta.url);

/**
 * Read one fixture as parsed JSON.
 *
 * @param name - File name in `fixtures/route/`.
 * @returns The parsed value.
 */
function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), "utf8"));
}

const STOP_A = { mapId: 9001, x: 1, y: 2, z: null };
const STOP_B = { mapId: 9002, x: -3, y: 4, z: 5.5 };

/**
 * Build a valid body and apply a patch to it.
 *
 * @param patch - Fields to add or replace; an `undefined` value removes the field.
 * @returns The body.
 */
function body(patch: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = { version: 1, stops: [STOP_A, STOP_B], ...patch };
  const present = Object.entries(base).filter(([, value]) => value !== undefined);
  return Object.fromEntries(present);
}

/**
 * Validate and return the problems, failing when the body is accepted.
 *
 * @param input - Body to validate.
 * @returns The details list.
 * @throws Error when the body is accepted.
 */
function problemsOf(input: unknown): { path: string; problem: string }[] {
  const result = validateRouteRequest(input);
  if (!("details" in result)) {
    throw new Error(`expected details, got ${JSON.stringify(result)}`);
  }
  return result.details;
}

/**
 * Validate and return the value, failing when the body is rejected.
 *
 * @param input - Body to validate.
 * @returns The validated request.
 * @throws Error when the body is rejected.
 */
function valueOf(input: unknown): ValidRouteRequest {
  const result = validateRouteRequest(input);
  if (!("value" in result)) {
    throw new Error(`expected value, got ${JSON.stringify(result)}`);
  }
  return result.value;
}

describe("validateRouteRequest fixtures and defaults", () => {
  it("accepts request-p1-minimal with every default applied", () => {
    const value = valueOf(fixture("request-p1-minimal.json"));
    expect(value.options).toEqual({
      variants: ["fastest", "safer", "cheapest", "groundOnly"],
      avoidSteep: false,
      useHearthstone: true,
      densifyYd: 4,
    });
    expect(value.profileId).toBeUndefined();
    expect(value.overrides).toBeUndefined();
    expect(value.stops).toEqual([
      { mapId: 9001, x: 100, y: 200, z: null },
      { mapId: 9001, x: -500, y: 150, z: -50 },
    ]);
  });

  it("accepts request-p1-full and passes overrides on unparsed", () => {
    const value = valueOf(fixture("request-p1-full.json"));
    expect(value.profileId).toBe(3);
    expect(value.overrides).toEqual({ level: 12 });
    expect(value.options.densifyYd).toBe(4);
  });

  it("treats an absent z as null", () => {
    const value = valueOf(body({ stops: [{ mapId: 1, x: 0, y: 0 }, STOP_B] }));
    expect(value.stops[0]?.z).toBeNull();
  });

  it("ignores unknown keys", () => {
    const value = valueOf({ ...body(), extra: 1, stops: [{ ...STOP_A, extra: true }, STOP_B] });
    expect(value.stops[0]).toEqual({ mapId: 9001, x: 1, y: 2, z: null });
  });

  it("deduplicates variants and puts them in canonical order", () => {
    const value = valueOf(body({ options: { variants: ["groundOnly", "fastest", "groundOnly", "safer"] } }));
    expect(value.options.variants).toEqual(["fastest", "safer", "groundOnly"]);
  });

  it("keeps explicit option values", () => {
    const value = valueOf(body({ options: { avoidSteep: true, useHearthstone: false, densifyYd: 0 } }));
    expect(value.options).toMatchObject({ avoidSteep: true, useHearthstone: false, densifyYd: 0 });
  });
});

describe("validateRouteRequest version", () => {
  it("answers { version } for a number other than 1 before any other check", () => {
    expect(validateRouteRequest({ version: 2, stops: "bad", options: 5 })).toEqual({ version: 2 });
  });

  it("reports a missing version as required", () => {
    expect(problemsOf(body({ version: undefined }))).toEqual([{ path: "version", problem: "required" }]);
  });

  it.each([["1"], [null], [true], [{}]])("reports version %j as type", (version) => {
    expect(problemsOf(body({ version }))).toEqual([{ path: "version", problem: "type" }]);
  });
});

describe("validateRouteRequest body shape", () => {
  it.each([[null], [[]], ["text"], [7], [true], [undefined]])("reports %j as one type detail", (input) => {
    expect(problemsOf(input)).toEqual([{ path: "", problem: "type" }]);
  });
});

describe("validateRouteRequest stops", () => {
  it("reports a missing stops as required", () => {
    expect(problemsOf(body({ stops: undefined }))).toEqual([{ path: "stops", problem: "required" }]);
  });

  it("reports a non-array stops as type", () => {
    expect(problemsOf(body({ stops: {} }))).toEqual([{ path: "stops", problem: "type" }]);
  });

  it("accepts 2 and 8 stops and rejects 1 and 9", () => {
    const many = (count: number) => Array.from({ length: count }, () => STOP_A);
    expect(valueOf(body({ stops: many(2) })).stops).toHaveLength(2);
    expect(valueOf(body({ stops: many(8) })).stops).toHaveLength(8);
    expect(problemsOf(body({ stops: many(1) }))).toEqual([{ path: "stops", problem: "length" }]);
    expect(problemsOf(body({ stops: many(9) }))).toEqual([{ path: "stops", problem: "length" }]);
  });

  it("reports a non-object stop as type at its index", () => {
    expect(problemsOf(body({ stops: [STOP_A, 5] }))).toEqual([{ path: "stops.1", problem: "type" }]);
  });

  it("checks mapId as an integer from 0 to 2^31 - 1", () => {
    const at = (mapId: unknown) => body({ stops: [{ ...STOP_A, mapId }, STOP_B] });
    expect(valueOf(at(0)).stops[0]?.mapId).toBe(0);
    expect(valueOf(at(2 ** 31 - 1)).stops[0]?.mapId).toBe(2 ** 31 - 1);
    expect(problemsOf(at(2 ** 31))).toEqual([{ path: "stops.0.mapId", problem: "range" }]);
    expect(problemsOf(at(-1))).toEqual([{ path: "stops.0.mapId", problem: "range" }]);
    expect(problemsOf(at(1.5))).toEqual([{ path: "stops.0.mapId", problem: "type" }]);
    expect(problemsOf(at("1"))).toEqual([{ path: "stops.0.mapId", problem: "type" }]);
    expect(problemsOf(body({ stops: [{ x: 0, y: 0 }, STOP_B] }))).toEqual([{ path: "stops.0.mapId", problem: "type" }]);
  });

  it("checks x and y as finite numbers with an absolute value of at most 20000", () => {
    const at = (x: unknown, y: unknown = 0) => body({ stops: [STOP_A, { ...STOP_B, x, y }] });
    expect(valueOf(at(20000, -20000)).stops[1]).toMatchObject({ x: 20000, y: -20000 });
    expect(problemsOf(at(20000.01))).toEqual([{ path: "stops.1.x", problem: "range" }]);
    expect(problemsOf(at(0, -20000.01))).toEqual([{ path: "stops.1.y", problem: "range" }]);
    expect(problemsOf(at("1"))).toEqual([{ path: "stops.1.x", problem: "type" }]);
    expect(problemsOf(at(Number.NaN))).toEqual([{ path: "stops.1.x", problem: "type" }]);
    expect(problemsOf(at(Number.POSITIVE_INFINITY))).toEqual([{ path: "stops.1.x", problem: "type" }]);
    expect(problemsOf(body({ stops: [STOP_A, { mapId: 1, y: 0 }] }))).toEqual([{ path: "stops.1.x", problem: "type" }]);
  });

  it("checks z as a finite number or null", () => {
    const at = (z: unknown) => body({ stops: [{ ...STOP_A, z }, STOP_B] });
    expect(valueOf(at(-12.5)).stops[0]?.z).toBe(-12.5);
    expect(valueOf(at(null)).stops[0]?.z).toBeNull();
    expect(problemsOf(at("1"))).toEqual([{ path: "stops.0.z", problem: "type" }]);
    expect(problemsOf(at(Number.POSITIVE_INFINITY))).toEqual([{ path: "stops.0.z", problem: "type" }]);
  });
});

describe("validateRouteRequest profileId", () => {
  it("accepts a positive integer and rejects the rest", () => {
    expect(valueOf(body({ profileId: 7 })).profileId).toBe(7);
    expect(problemsOf(body({ profileId: 0 }))).toEqual([{ path: "profileId", problem: "range" }]);
    expect(problemsOf(body({ profileId: -3 }))).toEqual([{ path: "profileId", problem: "range" }]);
    expect(problemsOf(body({ profileId: 2 ** 60 }))).toEqual([{ path: "profileId", problem: "range" }]);
    expect(problemsOf(body({ profileId: 1.5 }))).toEqual([{ path: "profileId", problem: "type" }]);
    expect(problemsOf(body({ profileId: "3" }))).toEqual([{ path: "profileId", problem: "type" }]);
    expect(problemsOf(body({ profileId: null }))).toEqual([{ path: "profileId", problem: "type" }]);
  });
});

describe("validateRouteRequest options", () => {
  it("rejects a non-object options as type", () => {
    expect(problemsOf(body({ options: 5 }))).toEqual([{ path: "options", problem: "type" }]);
    expect(problemsOf(body({ options: null }))).toEqual([{ path: "options", problem: "type" }]);
    expect(problemsOf(body({ options: [] }))).toEqual([{ path: "options", problem: "type" }]);
  });

  it("checks variants as a non-empty array of known kinds", () => {
    const at = (variants: unknown) => body({ options: { variants } });
    expect(problemsOf(at("fastest"))).toEqual([{ path: "options.variants", problem: "type" }]);
    expect(problemsOf(at([]))).toEqual([{ path: "options.variants", problem: "length" }]);
    expect(problemsOf(at(["fastest", "quickest", 3]))).toEqual([
      { path: "options.variants.1", problem: "enum" },
      { path: "options.variants.2", problem: "enum" },
    ]);
  });

  it("checks the booleans as type", () => {
    expect(problemsOf(body({ options: { avoidSteep: "yes", useHearthstone: 0 } }))).toEqual([
      { path: "options.avoidSteep", problem: "type" },
      { path: "options.useHearthstone", problem: "type" },
    ]);
  });

  it("accepts densifyYd 0, 2 and 50 and rejects 1 and 51", () => {
    const at = (densifyYd: unknown) => body({ options: { densifyYd } });
    expect(valueOf(at(0)).options.densifyYd).toBe(0);
    expect(valueOf(at(2)).options.densifyYd).toBe(2);
    expect(valueOf(at(50)).options.densifyYd).toBe(50);
    expect(problemsOf(at(1))).toEqual([{ path: "options.densifyYd", problem: "range" }]);
    expect(problemsOf(at(51))).toEqual([{ path: "options.densifyYd", problem: "range" }]);
    expect(problemsOf(at(-2))).toEqual([{ path: "options.densifyYd", problem: "range" }]);
    expect(problemsOf(at("4"))).toEqual([{ path: "options.densifyYd", problem: "type" }]);
  });
});

describe("validateRouteRequest reporting", () => {
  it("reports every problem at once, in field order", () => {
    const details = problemsOf({
      version: "x",
      stops: [{ mapId: 2 ** 31, x: 20001, y: "a", z: "b" }],
      profileId: 0,
      options: { variants: [], densifyYd: 99 },
    });
    expect(details).toEqual([
      { path: "version", problem: "type" },
      { path: "stops", problem: "length" },
      { path: "stops.0.mapId", problem: "range" },
      { path: "stops.0.x", problem: "range" },
      { path: "stops.0.y", problem: "type" },
      { path: "stops.0.z", problem: "type" },
      { path: "profileId", problem: "range" },
      { path: "options.variants", problem: "length" },
      { path: "options.densifyYd", problem: "range" },
    ]);
  });

  it("never throws on seeded random JSON values", () => {
    let seed = 20261212;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const keys = ["version", "stops", "mapId", "x", "y", "z", "profileId", "overrides", "options", "variants"];
    const make = (depth: number): unknown => {
      const pick = Math.floor(next() * (depth > 3 ? 6 : 8));
      switch (pick) {
        case 0:
          return null;
        case 1:
          return next() < 0.5;
        case 2:
          return Math.floor(next() * 40000) - 20000;
        case 3:
          return next() * 1e6 - 5e5;
        case 4:
          return ["fastest", "safer", "x", ""][Math.floor(next() * 4)];
        case 5:
          return [1, 2 ** 31, -1, Number.NaN, Number.POSITIVE_INFINITY][Math.floor(next() * 5)];
        case 6:
          return Array.from({ length: Math.floor(next() * 10) }, () => make(depth + 1));
        default: {
          const out: Record<string, unknown> = {};
          const count = Math.floor(next() * 6);
          for (let i = 0; i < count; i += 1) {
            out[keys[Math.floor(next() * keys.length)] ?? "x"] = make(depth + 1);
          }
          return out;
        }
      }
    };
    for (let i = 0; i < 3000; i += 1) {
      const input = make(0);
      const result = validateRouteRequest(input);
      const kinds = ["value", "version", "details"].filter((key) => key in result);
      expect(kinds).toHaveLength(1);
    }
  });
});
