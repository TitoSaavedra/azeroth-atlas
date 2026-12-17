import { describe, expect, it, vi } from "vitest";
import { installDebugHooks, type DebugHooksBridge, type DebugHooksTarget } from "./debug-hooks";
import type { RouteFlushReport } from "./route/route-flush";

/**
 * Builds a fake {@link DebugHooksBridge} for testing {@link installDebugHooks}.
 *
 * @returns Fake bridge and spies.
 */
function createFakeBridge(): {
  readonly bridge: DebugHooksBridge;
  readonly counters: ReturnType<typeof vi.fn>;
  readonly probeRouteFlush: ReturnType<typeof vi.fn>;
  readonly walkabilityAt: ReturnType<typeof vi.fn>;
} {
  const emptyRow = {
    count: 0,
    gapP50Yd: 0,
    gapP95Yd: 0,
    gapMaxYd: 0,
    excessP50Yd: 0,
    excessP95Yd: 0,
    excessMaxYd: 0,
  };
  const emptyReport: RouteFlushReport = {
    terrain: emptyRow,
    terrainClamped: emptyRow,
    structure: emptyRow,
    detail: emptyRow,
    skipped: 0,
    air: 0,
    samples: [],
  };
  const counters = vi.fn(() => ({ "route.legs": 9 }));
  const probeRouteFlush = vi.fn(() => Promise.resolve(emptyReport));
  const walkabilityAt = vi.fn(() => Promise.resolve({ layer: "terrain", drawn: "walkable", expected: "walkable" }));

  return {
    bridge: { counters, probeRouteFlush, walkabilityAt },
    counters,
    probeRouteFlush,
    walkabilityAt,
  };
}

describe("installDebugHooks", () => {
  it("leaves the target untouched when no debug flag is set", () => {
    const target: DebugHooksTarget = {};
    const { bridge } = createFakeBridge();

    installDebugHooks(target, bridge, {});
    expect("__wowmapDebug" in target).toBe(false);

    installDebugHooks(target, bridge, { route: false, walkability: false });
    expect("__wowmapDebug" in target).toBe(false);
  });

  it("exposes only counters and probeRouteFlush when only the route flag is set", async () => {
    const target: DebugHooksTarget = {};
    const { bridge, probeRouteFlush } = createFakeBridge();

    installDebugHooks(target, bridge, { route: true, walkability: false });

    expect(target.__wowmapDebug).toBeDefined();
    expect(Object.keys(target.__wowmapDebug ?? {}).sort()).toEqual(["counters", "probeRouteFlush"]);
    expect(target.__wowmapDebug?.walkabilityAt).toBeUndefined();
    expect(target.__wowmapDebug?.counters()).toEqual({ "route.legs": 9 });

    await target.__wowmapDebug?.probeRouteFlush?.(64);
    expect(probeRouteFlush).toHaveBeenCalledWith(64);
  });

  it("exposes only counters and walkabilityAt when only the walkability flag is set", async () => {
    const target: DebugHooksTarget = {};
    const { bridge, walkabilityAt } = createFakeBridge();

    installDebugHooks(target, bridge, { route: false, walkability: true });

    expect(target.__wowmapDebug).toBeDefined();
    expect(Object.keys(target.__wowmapDebug ?? {}).sort()).toEqual(["counters", "walkabilityAt"]);
    expect(target.__wowmapDebug?.probeRouteFlush).toBeUndefined();

    const sample = await target.__wowmapDebug?.walkabilityAt?.(120, 240);
    expect(walkabilityAt).toHaveBeenCalledWith(120, 240);
    expect(sample).toEqual({ layer: "terrain", drawn: "walkable", expected: "walkable" });
  });

  it("exposes both probe methods and counters when both flags are set", () => {
    const target: DebugHooksTarget = {};
    const { bridge } = createFakeBridge();

    installDebugHooks(target, bridge, { route: true, walkability: true });

    expect(Object.keys(target.__wowmapDebug ?? {}).sort()).toEqual(["counters", "probeRouteFlush", "walkabilityAt"]);
  });

  it("passes reserved walkability codes through as code:<n> from the bridge", async () => {
    const target: DebugHooksTarget = {};
    const { bridge, walkabilityAt } = createFakeBridge();
    walkabilityAt.mockResolvedValueOnce({ layer: "terrain", drawn: "code:99", expected: "walkable" });

    installDebugHooks(target, bridge, { walkability: true });

    const sample = await target.__wowmapDebug?.walkabilityAt?.(10, 20);
    expect(sample).toEqual({ layer: "terrain", drawn: "code:99", expected: "walkable" });
  });
});
