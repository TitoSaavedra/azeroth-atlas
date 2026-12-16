import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_ROUTE_STOP_LABEL_LENGTH,
  MAX_ROUTE_STOPS,
  ROUTE_STORAGE_KEY,
  readRouteState,
  writeRouteState,
  type RouteStateV1,
  type RouteStopV1,
} from "./route-persistence";

/**
 * In-memory `Storage` boundary fake for deterministic persistence tests.
 *
 * @returns In-memory storage fake exposing `getItem`, `setItem`, and backing `data` map.
 */
function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      data.set(key, value);
    },
  };
}

/**
 * Build a valid synthetic stop for persistence tests.
 *
 * @param index - Stop index used to vary synthetic coordinates.
 * @returns A valid {@link RouteStopV1}.
 */
function makeStop(index: number): RouteStopV1 {
  return {
    mapId: 9001,
    x: 100 + index * 10,
    y: -200 - index * 5,
    z: index % 2 === 0 ? 42.5 : null,
    label: index % 2 === 0 ? `Stop ${index}` : null,
  };
}

/**
 * Build a valid synthetic {@link RouteStateV1}.
 *
 * @param overrides - Partial overrides applied over the defaults.
 * @returns A valid {@link RouteStateV1}.
 */
function makeState(overrides: Partial<RouteStateV1> = {}): RouteStateV1 {
  return {
    version: 1,
    open: true,
    stops: [makeStop(0), makeStop(1)],
    profileId: 7,
    options: { avoidSteep: true, useHearthstone: false },
    variant: "fastest",
    ...overrides,
  };
}

/**
 * Parse every structured JSON warning line written to `console.warn`.
 *
 * @param calls - Captured `console.warn` call argument lists.
 * @returns Parsed JSON log objects.
 */
function parsedWarnings(calls: readonly (readonly unknown[])[]): Record<string, unknown>[] {
  return calls.map((args) => JSON.parse(String(args[0])) as Record<string, unknown>);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("route-persistence", () => {
  it("round-trips a valid RouteStateV1 through writeRouteState and readRouteState", () => {
    const storage = createMemoryStorage();
    const state = makeState();

    writeRouteState(storage, state);
    expect(storage.data.has(ROUTE_STORAGE_KEY)).toBe(true);
    expect(readRouteState(storage)).toEqual(state);
  });

  it("accepts boundary stop counts of 0 and 8 stops, null profileId, and 200-char label", () => {
    const storage = createMemoryStorage();
    const emptyState = makeState({ stops: [], profileId: null, open: false, variant: "groundOnly" });
    writeRouteState(storage, emptyState);
    expect(readRouteState(storage)).toEqual(emptyState);

    const maxStops = Array.from({ length: MAX_ROUTE_STOPS }, (_, i) => ({
      ...makeStop(i),
      label: i === 0 ? "a".repeat(MAX_ROUTE_STOP_LABEL_LENGTH) : null,
    }));
    const fullState = makeState({ stops: maxStops, variant: "cheapest" });
    writeRouteState(storage, fullState);
    expect(readRouteState(storage)).toEqual(fullState);
  });

  it("returns null silently when the storage key is absent", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();

    expect(readRouteState(storage)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("returns null and logs route.storage.ignored on unknown version", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    storage.setItem(ROUTE_STORAGE_KEY, JSON.stringify({ ...makeState(), version: 2 }));

    expect(readRouteState(storage)).toBeNull();
    const warnings = parsedWarnings(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("route.storage.ignored");
    expect(String(warnings[0]?.reason)).toContain("unknown_version");
  });

  it("returns null and logs route.storage.ignored on invalid JSON", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    storage.setItem(ROUTE_STORAGE_KEY, "{not valid json");

    expect(readRouteState(storage)).toBeNull();
    const warnings = parsedWarnings(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("route.storage.ignored");
    expect(warnings[0]?.reason).toBe("invalid_json");
  });

  it("returns null on 9 stops", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    const nineStops = Array.from({ length: MAX_ROUTE_STOPS + 1 }, (_, i) => makeStop(i));
    storage.setItem(ROUTE_STORAGE_KEY, JSON.stringify(makeState({ stops: nineStops })));

    expect(readRouteState(storage)).toBeNull();
    const warnings = parsedWarnings(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("route.storage.ignored");
    expect(String(warnings[0]?.reason)).toContain("stops:too_many");
  });

  it("returns null on a non-finite coordinate", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    // JSON.stringify turns NaN/Infinity into null; non-numeric or null coordinates fail finite checks.
    const badStop = { mapId: 9001, x: null, y: 10, z: 0, label: null };
    storage.setItem(ROUTE_STORAGE_KEY, JSON.stringify({ ...makeState(), stops: [badStop] }));

    expect(readRouteState(storage)).toBeNull();
    const warnings = parsedWarnings(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("route.storage.ignored");
    expect(String(warnings[0]?.reason)).toContain("stops[0].x:not_finite");
  });

  it("returns null on a bad variant", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    storage.setItem(ROUTE_STORAGE_KEY, JSON.stringify({ ...makeState(), variant: "teleport" }));

    expect(readRouteState(storage)).toBeNull();
    const warnings = parsedWarnings(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("route.storage.ignored");
    expect(String(warnings[0]?.reason)).toContain("variant:invalid");
  });

  it("rejects oversized stop labels and non-positive profileId", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    const badLabelStop = { ...makeStop(0), label: "x".repeat(MAX_ROUTE_STOP_LABEL_LENGTH + 1) };
    storage.setItem(ROUTE_STORAGE_KEY, JSON.stringify({ ...makeState(), stops: [badLabelStop], profileId: 0 }));

    expect(readRouteState(storage)).toBeNull();
    const warnings = parsedWarnings(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.reasons).toEqual(["stops[0].label:invalid", "profileId:invalid"]);
  });

  it("logs one route.storage.ignored carrying all three reasons when a value has three faults", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    const nineStops = Array.from({ length: MAX_ROUTE_STOPS + 1 }, (_, i) => makeStop(i));
    storage.setItem(
      ROUTE_STORAGE_KEY,
      JSON.stringify({
        ...makeState(),
        version: 99,
        stops: nineStops,
        variant: "invalid_mode",
      }),
    );

    expect(readRouteState(storage)).toBeNull();
    const warnings = parsedWarnings(warnSpy.mock.calls);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toBe("route.storage.ignored");
    const reasons = warnings[0]?.reasons as string[];
    expect(reasons).toEqual(["unknown_version", "stops:too_many", "variant:invalid"]);
    expect(String(warnings[0]?.reason)).toContain("unknown_version");
    expect(String(warnings[0]?.reason)).toContain("stops:too_many");
    expect(String(warnings[0]?.reason)).toContain("variant:invalid");
  });

  it("never throws on arbitrary or malformed storage inputs (fuzz)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const samples = [
      "",
      "null",
      "[]",
      "123",
      '"string"',
      "{}",
      '{"version":1,"open":"yes","stops":"bad","profileId":-5,"options":null,"variant":42}',
      '{"version":1,"open":true,"stops":[null,123,{"mapId":-1,"x":"NaN","y":null,"z":"bad","label":99}],"profileId":1.5,"options":{"avoidSteep":1,"useHearthstone":"no"},"variant":"safer"}',
      '{"__proto__":{"polluted":true},"version":1,"open":true,"stops":[],"profileId":null,"options":{"avoidSteep":false,"useHearthstone":false},"variant":"fastest"}',
      "{{{truncated",
    ];
    for (const raw of samples) {
      const storage = createMemoryStorage();
      storage.setItem(ROUTE_STORAGE_KEY, raw);
      const result = readRouteState(storage);
      if (result !== null) {
        expect(result.version).toBe(1);
        expect(typeof result.open).toBe("boolean");
        expect(Array.isArray(result.stops)).toBe(true);
        expect(result.stops.length).toBeLessThanOrEqual(MAX_ROUTE_STOPS);
      }
    }
  });
});
