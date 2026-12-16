import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  type ApiErrorDetail,
  type RequestOptions,
  type RouteRequestDto,
  type RouteResponseDto,
} from "@wowmap/api-client";
import type { PickResult, RouteOverlayInput, RouteSetResult } from "../engine-bridge";
import { log } from "../log";
import { createRouteShellPort, offerRouteStop, type RouteInboxTarget } from "./route-inbox";
import { readRouteState, writeRouteState } from "./route-persistence";
import { createRouteStore, type RouteMessage, type RouteStop, type RouteStoreDeps } from "./route-store.svelte";

/** Absolute path to the golden route fixtures directory. */
const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../../api/test/fixtures/route");

/**
 * Assert that a value is defined and return it, replacing non-null assertions in tests.
 *
 * @param value - Possibly nullish value.
 * @param label - Context label for the error message.
 * @returns The non-nullish value.
 * @throws {Error} When `value` is `undefined` or `null`.
 */
function must<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`expected ${label} to be defined`);
  }
  return value;
}

/**
 * Load a 200 route response fixture from `api/test/fixtures/route/`.
 *
 * @param filename - Fixture file name.
 * @returns Parsed route response body.
 */
function loadRouteFixture(filename: string): RouteResponseDto {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, filename), "utf8")) as RouteResponseDto;
}

/**
 * Build an {@link ApiError} from a golden error fixture file.
 *
 * @param filename - Error fixture filename (for example `"error-422-stop_unwalkable.json"`).
 * @param status - HTTP status code.
 * @returns Constructed {@link ApiError}.
 */
function loadErrorFixture(filename: string, status: number): ApiError {
  const body = JSON.parse(readFileSync(join(FIXTURES_DIR, filename), "utf8")) as {
    readonly error: string;
    readonly message: string;
    readonly requestId?: string;
    readonly details?: readonly ApiErrorDetail[];
  };
  return new ApiError({
    status,
    code: body.error,
    method: "POST",
    path: "/api/route",
    traceId: "00000000000000000000000000000001",
    message: body.message,
    details: body.details ?? [],
    requestId: body.requestId ?? null,
  });
}

/** Deferred promise handle for controlling fake API responses. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * Create a manually resolvable promise.
 *
 * @returns Deferred handle.
 */
function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Flush queued microtasks so resolved or rejected route promises settle in tests.
 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

/** Recorded call to fake `client.route`. */
interface RecordedRequest {
  readonly body: RouteRequestDto;
  readonly signal: AbortSignal | undefined;
  readonly deferred: Deferred<RouteResponseDto>;
}

/** Fake boundary harness for {@link createRouteStore} tests. */
interface StoreHarness {
  readonly deps: RouteStoreDeps;
  readonly requests: RecordedRequest[];
  readonly bridgeCalls: {
    readonly setRoute: (RouteOverlayInput | null)[];
    readonly setRouteHover: (number | null)[];
    readonly setRouteSelection: (number | null)[];
    readonly flyToRouteLeg: number[];
    readonly toClientPointArgs: [number, number][];
  };
  readonly storage: Pick<Storage, "getItem" | "setItem">;
  readonly ui: RouteInboxTarget;
  readonly stopCounts: number[];
  readonly notifications: RouteMessage[];
  outsideMapCount: number;
  setRouteImpl: (input: RouteOverlayInput | null) => RouteSetResult;
  toClientPointImpl: (
    x: number,
    y: number,
  ) => { readonly mapId: number; readonly x: number; readonly y: number } | null;
  advanceTimers(ms: number): void;
}

/**
 * Create a synthetic stop input without local id.
 *
 * @param n - Sequence number.
 * @returns Stop payload suitable for `store.addStop`.
 */
function makeStop(n: number): Omit<RouteStop, "id"> {
  return {
    point: { mapId: 9001, x: 100 + n * 10, y: 200 + n * 10, z: null },
    label: `Point ${String(n)}`,
    source: "pin",
  };
}

/**
 * Build a complete fake-boundary harness for testing {@link createRouteStore}.
 *
 * @returns Harness exposing controllable timers, storage, client, bridge, and shell port.
 */
function createHarness(): StoreHarness {
  const requests: RecordedRequest[] = [];
  const bridgeCalls = {
    setRoute: [] as (RouteOverlayInput | null)[],
    setRouteHover: [] as (number | null)[],
    setRouteSelection: [] as (number | null)[],
    flyToRouteLeg: [] as number[],
    toClientPointArgs: [] as [number, number][],
  };
  const backingStorage = new Map<string, string>();
  const storage: Pick<Storage, "getItem" | "setItem"> = {
    getItem(key) {
      return backingStorage.get(key) ?? null;
    },
    setItem(key, value) {
      backingStorage.set(key, value);
    },
  };
  const ui: RouteInboxTarget = {
    routeOpen: false,
    routePick: null,
    routeAddStop: null,
    routePendingStops: [],
    routeStopCount: 0,
  };
  const stopCounts: number[] = [];
  const basePort = createRouteShellPort(ui);
  const shell = {
    ...basePort,
    setRouteStopCount(count: number) {
      stopCounts.push(count);
      basePort.setRouteStopCount(count);
    },
  };

  let clock = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { readonly due: number; readonly run: () => void }>();
  const notifications: RouteMessage[] = [];

  const harness: StoreHarness = {
    requests,
    bridgeCalls,
    storage,
    ui,
    stopCounts,
    notifications,
    outsideMapCount: 0,
    setRouteImpl: () => ({ samples: 12, spacingYd: 2, skippedLegs: [] }),
    toClientPointImpl: (x, y) => ({ mapId: 9001, x, y }),
    advanceTimers(ms: number) {
      clock += ms;
      for (;;) {
        let nextEntry: [number, { readonly due: number; readonly run: () => void }] | null = null;
        for (const entry of timers.entries()) {
          if (entry[1].due <= clock && (nextEntry === null || entry[1].due < nextEntry[1].due)) {
            nextEntry = entry;
          }
        }
        if (nextEntry === null) {
          break;
        }
        timers.delete(nextEntry[0]);
        nextEntry[1].run();
      }
    },
    deps: {
      client: {
        route(body: RouteRequestDto, opts?: RequestOptions) {
          const deferred = createDeferred<RouteResponseDto>();
          if (opts?.signal) {
            opts.signal.addEventListener(
              "abort",
              () => {
                deferred.reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          }
          requests.push({ body, signal: opts?.signal, deferred });
          return deferred.promise;
        },
      },
      bridge: {
        setRoute(input) {
          bridgeCalls.setRoute.push(input);
          return harness.setRouteImpl(input);
        },
        setRouteHover(index) {
          bridgeCalls.setRouteHover.push(index);
        },
        setRouteSelection(index) {
          bridgeCalls.setRouteSelection.push(index);
        },
        flyToRouteLeg(index) {
          bridgeCalls.flyToRouteLeg.push(index);
        },
        toClientPoint(x, y) {
          bridgeCalls.toClientPointArgs.push([x, y]);
          return harness.toClientPointImpl(x, y);
        },
      },
      storage,
      shell,
      notify(message) {
        notifications.push(message);
      },
      onOutsideMap() {
        harness.outsideMapCount += 1;
      },
      now: () => clock,
      setTimeout(run, ms) {
        const id = nextTimerId;
        nextTimerId += 1;
        timers.set(id, { due: clock + ms, run });
        return id;
      },
      clearTimeout(handle) {
        if (typeof handle === "number") {
          timers.delete(handle);
        }
      },
    },
  };

  return harness;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createRouteStore", () => {
  const twoStopsFixture = loadRouteFixture("two-stops-walk-elevator.json");
  const dangerSaferFixture = loadRouteFixture("danger-safer.json");

  it("debounces a burst of 5 changes within 300 ms into one request", async () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    h.advanceTimers(50);
    store.addStop(makeStop(2));
    h.advanceTimers(50);
    store.setOption("avoidSteep", true);
    h.advanceTimers(50);
    store.setOption("useHearthstone", false);
    h.advanceTimers(50);
    store.selectProfile(7);

    expect(h.requests).toHaveLength(0);
    h.advanceTimers(299);
    expect(h.requests).toHaveLength(0);
    h.advanceTimers(1);

    expect(h.requests).toHaveLength(1);
    const req0 = must(h.requests[0], "first request");
    expect(req0.body).toEqual({
      version: 1,
      stops: [
        { mapId: 9001, x: 110, y: 210, z: null },
        { mapId: 9001, x: 120, y: 220, z: null },
      ],
      profileId: 7,
      options: { avoidSteep: true, useHearthstone: false },
    });

    req0.deferred.resolve(twoStopsFixture);
    await flushMicrotasks();
    expect(store.status).toBe("ready");
    expect(store.response).toBe(twoStopsFixture);
    store.dispose();
  });

  it("aborts an in-flight request on change and leaves state untouched by the abort", async () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(1);
    const first = must(h.requests[0], "first request");
    expect(store.status).toBe("requesting");

    store.setOption("avoidSteep", true);
    expect(first.signal?.aborted).toBe(true);
    await flushMicrotasks();

    expect(store.status).toBe("requesting");
    expect(store.error).toBeNull();

    h.advanceTimers(300);
    expect(h.requests).toHaveLength(2);
    must(h.requests[1], "second request").deferred.resolve(twoStopsFixture);
    await flushMicrotasks();
    expect(store.status).toBe("ready");
    expect(store.error).toBeNull();
    store.dispose();
  });

  it("keeps the selected variant when still present and falls back to fastest when absent", async () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    h.advanceTimers(300);
    must(h.requests[0], "first request").deferred.resolve(dangerSaferFixture);
    await flushMicrotasks();

    store.selectVariant("safer");
    expect(store.selectedVariant).toBe("safer");
    expect(h.requests).toHaveLength(1);

    // Re-request returning a fixture that does not contain "safer" in variants.
    store.setOption("avoidSteep", true);
    h.advanceTimers(300);
    const withoutSafer: RouteResponseDto = {
      ...twoStopsFixture,
      variants: twoStopsFixture.variants.filter((v) => v.kind !== "safer"),
    };
    must(h.requests[1], "second request").deferred.resolve(withoutSafer);
    await flushMicrotasks();

    expect(store.selectedVariant).toBe("fastest");
    store.dispose();
  });

  it("maps hard errors (E8 stop_unwalkable and E10 map_not_baked), clears map/response, and supports retry", async () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    h.advanceTimers(300);

    must(h.requests[0], "first request").deferred.reject(loadErrorFixture("error-422-stop_unwalkable.json", 422));
    await flushMicrotasks();

    expect(store.status).toBe("error");
    expect(store.response).toBeNull();
    expect(h.bridgeCalls.setRoute.at(-1)).toBeNull();
    expect(store.error).toEqual({
      key: "route.error.stop_unwalkable",
      params: { stop: "B", yd: 57.3 },
    });
    expect(store.errorStops).toEqual([1, 0]);
    expect(store.retryable).toBe(false);

    // Trigger E10 map_not_baked.
    store.setOption("avoidSteep", true);
    h.advanceTimers(300);
    must(h.requests[1], "second request").deferred.reject(loadErrorFixture("error-422-map_not_baked.json", 422));
    await flushMicrotasks();

    expect(store.status).toBe("error");
    expect(store.error?.key).toBe("route.error.map_not_baked");
    expect(store.errorStops).toEqual([1]);

    // Trigger a retryable error (504 route_timeout) and call retry().
    store.setOption("avoidSteep", false);
    h.advanceTimers(300);
    must(h.requests[2], "third request").deferred.reject(loadErrorFixture("error-504-route_timeout.json", 504));
    await flushMicrotasks();

    expect(store.retryable).toBe(true);
    store.retry();
    expect(h.requests).toHaveLength(4);
    must(h.requests[3], "fourth request").deferred.resolve(twoStopsFixture);
    await flushMicrotasks();
    expect(store.status).toBe("ready");
    expect(store.error).toBeNull();
    expect(store.errorStops).toEqual([]);
    store.dispose();
  });

  it("rejects unknown response version 2 as route.error.generic and logs route.response.version_unknown", async () => {
    const warnSpy = vi.spyOn(log, "warn");
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    h.advanceTimers(300);

    const v2Response = { ...twoStopsFixture, version: 2 } as unknown as RouteResponseDto;
    must(h.requests[0], "first request").deferred.resolve(v2Response);
    await flushMicrotasks();

    expect(store.status).toBe("error");
    expect(store.response).toBeNull();
    expect(store.error).toEqual({ key: "route.error.generic", params: { code: "2" } });
    expect(h.bridgeCalls.setRoute.at(-1)).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith("route.response.version_unknown", { version: 2 });
    store.dispose();
  });

  it("updates z with chooseFloor and throws RangeError on unknown id or NaN", () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(1);

    const firstId = must(store.stops[0], "first stop").id;
    store.chooseFloor(firstId, 42.5);
    expect(must(store.stops[0], "updated stop").point.z).toBe(42.5);
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(2);
    expect(must(must(h.requests[1], "second request").body.stops[0], "first body stop").z).toBe(42.5);

    store.chooseFloor(firstId, null);
    expect(must(store.stops[0], "reset stop").point.z).toBeNull();

    expect(() => {
      store.chooseFloor("missing-id", 10);
    }).toThrow(RangeError);
    expect(() => {
      store.chooseFloor(firstId, Number.NaN);
    }).toThrow(RangeError);
    expect(() => {
      store.removeStop("missing-id");
    }).toThrow(RangeError);
    expect(() => {
      store.moveStop("missing-id", 0);
    }).toThrow(RangeError);
    expect(() => {
      store.moveStop(firstId, -1);
    }).toThrow(RangeError);
    expect(() => {
      store.moveStop(firstId, 2);
    }).toThrow(RangeError);
    store.dispose();
  });

  it("enforces the 8-stop limit, notifies route.stops.limit on the 9th addStop, and publishes stop counts", () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    for (let i = 1; i <= 8; i += 1) {
      store.addStop(makeStop(i));
    }
    expect(store.stops).toHaveLength(8);
    expect(h.notifications).toEqual([]);
    expect(h.ui.routeStopCount).toBe(8);

    store.addStop(makeStop(9));
    expect(store.stops).toHaveLength(8);
    expect(h.notifications).toEqual([{ key: "route.stops.limit", params: {} }]);

    // Initial boot (0) + 8 adds -> last published count is 8.
    expect(h.stopCounts).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    store.removeStop(must(store.stops[0], "first stop").id);
    expect(h.ui.routeStopCount).toBe(7);

    store.clear();
    expect(store.stops).toHaveLength(0);
    expect(store.status).toBe("idle");
    expect(h.ui.routeStopCount).toBe(0);

    store.dispose();
    expect(h.ui.routeStopCount).toBe(0);
  });

  it("forwards hoverLeg and selectLeg to the bridge", () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.hoverLeg(2);
    expect(store.hoveredLeg).toBe(2);
    expect(h.bridgeCalls.setRouteHover).toEqual([2]);

    store.hoverLeg(null);
    expect(store.hoveredLeg).toBeNull();
    expect(h.bridgeCalls.setRouteHover).toEqual([2, null]);

    store.selectLeg(1);
    expect(store.selectedLeg).toBe(1);
    expect(h.bridgeCalls.setRouteSelection).toEqual([1]);
    expect(h.bridgeCalls.flyToRouteLeg).toEqual([1]);

    store.selectLeg(null);
    expect(store.selectedLeg).toBeNull();
    expect(h.bridgeCalls.setRouteSelection).toEqual([1, null]);
    expect(h.bridgeCalls.flyToRouteLeg).toEqual([1]);
    store.dispose();
  });

  it("handles plain Error with name RouteInputError and problems by logging, clearing map, and keeping cards", async () => {
    const warnSpy = vi.spyOn(log, "warn");
    const h = createHarness();
    const overlayErr = Object.assign(new Error("invalid overlay"), {
      name: "RouteInputError",
      problems: ["leg[0]: empty", "stop[1]: NaN"],
    });
    h.setRouteImpl = (input) => {
      if (input !== null) {
        throw overlayErr;
      }
      return { samples: 0, spacingYd: 2, skippedLegs: [] };
    };

    const store = createRouteStore(h.deps);
    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    h.advanceTimers(300);
    must(h.requests[0], "first request").deferred.resolve(twoStopsFixture);
    await flushMicrotasks();

    expect(warnSpy).toHaveBeenCalledWith("route.overlay.rejected", { problems: 2 });
    expect(h.bridgeCalls.setRoute.at(-1)).toBeNull();
    expect(store.response).toBe(twoStopsFixture);
    expect(store.error).toBeNull();
    expect(store.status).toBe("ready");
    store.dispose();
  });

  it("registers and unregisters pick mode, prefers surface over worldX/worldY, and calls onOutsideMap on null", () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.setPickMode(true);
    expect(store.pickMode).toBe(true);
    const routePick = must(h.ui.routePick, "routePick callback");

    const pickWithSurface: PickResult = {
      kind: "terrain",
      worldX: 1,
      worldY: 2,
      surface: { x: 500, y: 600, displayedZ: 12 },
    };
    routePick(pickWithSurface);
    expect(h.bridgeCalls.toClientPointArgs[0]).toEqual([500, 600]);
    expect(must(store.stops[0], "surface stop").point).toEqual({ mapId: 9001, x: 500, y: 600, z: null });
    expect(must(store.stops[0], "surface stop").source).toBe("map");

    const pickWithoutSurface: PickResult = {
      kind: "terrain",
      worldX: 700,
      worldY: 800,
      surface: null,
    };
    routePick(pickWithoutSurface);
    expect(h.bridgeCalls.toClientPointArgs[1]).toEqual([700, 800]);
    expect(must(store.stops[1], "world stop").point).toEqual({ mapId: 9001, x: 700, y: 800, z: null });

    h.toClientPointImpl = () => null;
    routePick(pickWithoutSurface);
    expect(h.outsideMapCount).toBe(1);
    expect(store.stops).toHaveLength(2);

    store.setPickMode(false);
    expect(store.pickMode).toBe(false);
    expect(h.ui.routePick).toBeNull();
    store.dispose();
  });

  it("drains queued inbox stops on creation, round-trips persistence, and writes open: false on dispose", () => {
    const h = createHarness();
    writeRouteState(h.storage, {
      version: 1,
      open: true,
      stops: [{ mapId: 9001, x: 10, y: 20, z: 5, label: "Saved" }],
      profileId: 3,
      options: { avoidSteep: true, useHearthstone: false },
      variant: "cheapest",
    });

    offerRouteStop(h.ui, {
      point: { mapId: 9002, x: 30, y: 40, z: null },
      label: "Queued",
      source: "search",
    });

    const store = createRouteStore(h.deps);
    expect(h.ui.routePendingStops).toEqual([]);
    expect(store.stops).toHaveLength(2);
    const stop0 = must(store.stops[0], "restored stop");
    const stop1 = must(store.stops[1], "queued stop");
    expect(stop0.source).toBe("restored");
    expect(stop0.point).toEqual({ mapId: 9001, x: 10, y: 20, z: 5 });
    expect(stop1.source).toBe("search");
    expect(store.profileId).toBe(3);
    expect(store.options).toEqual({ avoidSteep: true, useHearthstone: false });
    expect(store.selectedVariant).toBe("cheapest");

    const openSnapshot = must(readRouteState(h.storage), "open snapshot");
    expect(openSnapshot.open).toBe(true);
    expect(openSnapshot.stops).toHaveLength(2);

    store.dispose();
    const closedSnapshot = must(readRouteState(h.storage), "closed snapshot");
    expect(closedSnapshot.open).toBe(false);
    expect(h.ui.routeAddStop).toBeNull();
    expect(h.ui.routePick).toBeNull();
  });

  it("reorders stops with moveStop and reverse and triggers debounced re-requests in the new order", () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    store.addStop(makeStop(3));
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(1);
    expect(must(h.requests[0], "initial request").body.stops.map((s) => s.x)).toEqual([110, 120, 130]);

    const firstId = must(store.stops[0], "first stop").id;
    store.moveStop(firstId, 2);
    expect(store.stops.map((s) => s.label)).toEqual(["Point 2", "Point 3", "Point 1"]);
    expect(h.requests).toHaveLength(1);
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(2);
    expect(must(h.requests[1], "moved request").body.stops.map((s) => s.x)).toEqual([120, 130, 110]);

    // Moving a stop to its current index is a no-op and sends no request.
    store.moveStop(firstId, 2);
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(2);

    store.reverse();
    expect(store.stops.map((s) => s.label)).toEqual(["Point 1", "Point 3", "Point 2"]);
    expect(h.requests).toHaveLength(2);
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(3);
    expect(must(h.requests[2], "reversed request").body.stops.map((s) => s.x)).toEqual([110, 130, 120]);

    store.dispose();
  });

  it("sends current state and persists pending edits when retry() runs during a debounce window", async () => {
    const h = createHarness();
    const store = createRouteStore(h.deps);

    store.addStop(makeStop(1));
    store.addStop(makeStop(2));
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(1);

    must(h.requests[0], "first request").deferred.reject(loadErrorFixture("error-503-router_unavailable.json", 503));
    await flushMicrotasks();
    expect(store.status).toBe("error");
    expect(store.retryable).toBe(true);

    store.setOption("avoidSteep", true);
    store.addStop(makeStop(3));
    // Still inside the 300 ms debounce window: retry() must not send stale lastBody or drop persistence.
    store.retry();

    expect(h.requests).toHaveLength(2);
    const retryBody = must(h.requests[1], "retry request").body;
    expect(retryBody.options?.avoidSteep).toBe(true);
    expect(retryBody.stops.map((s) => s.x)).toEqual([110, 120, 130]);

    const persisted = must(readRouteState(h.storage), "persisted state after retry");
    expect(persisted.options.avoidSteep).toBe(true);
    expect(persisted.stops).toHaveLength(3);

    // Debounce timer was cleared by retry(), so advancing time sends no duplicate request.
    h.advanceTimers(300);
    expect(h.requests).toHaveLength(2);

    store.dispose();
  });
});
