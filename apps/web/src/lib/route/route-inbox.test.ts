import { describe, expect, it } from "vitest";
import { createRouteShellPort, offerRouteStop, type PendingRouteStop, type RouteInboxTarget } from "./route-inbox";

/**
 * Create a synthetic pending stop for inbox tests.
 *
 * @param n - Sequence number used to distinguish stops.
 * @returns Synthetic {@link PendingRouteStop}.
 */
function makePendingStop(n: number): PendingRouteStop {
  return {
    point: { mapId: 9001, x: n * 10, y: n * 20, z: null },
    label: `Stop ${String(n)}`,
    source: n % 2 === 0 ? "pin" : "search",
  };
}

/**
 * Create an empty {@link RouteInboxTarget} for testing.
 *
 * @returns Fresh shell inbox state.
 */
function makeInboxTarget(): RouteInboxTarget {
  return {
    routeOpen: false,
    routePick: null,
    routeAddStop: null,
    routePendingStops: [],
    routeStopCount: 0,
  };
}

describe("offerRouteStop", () => {
  it("delivers directly to routeAddStop when the store is mounted", () => {
    const ui = makeInboxTarget();
    const received: PendingRouteStop[] = [];
    ui.routeAddStop = (stop) => {
      received.push(stop);
    };

    const stop = makePendingStop(1);
    expect(offerRouteStop(ui, stop)).toBe("added");
    expect(received).toEqual([stop]);
    expect(ui.routePendingStops).toEqual([]);
    expect(ui.routeOpen).toBe(false);
  });

  it("queues stops and sets routeOpen to true when the store is not mounted", () => {
    const ui = makeInboxTarget();
    const stop = makePendingStop(2);

    expect(offerRouteStop(ui, stop)).toBe("queued");
    expect(ui.routePendingStops).toEqual([stop]);
    expect(ui.routeOpen).toBe(true);
  });

  it("returns full at 8 queued stops without appending a 9th", () => {
    const ui = makeInboxTarget();
    for (let i = 0; i < 8; i += 1) {
      expect(offerRouteStop(ui, makePendingStop(i))).toBe("queued");
    }
    expect(ui.routePendingStops).toHaveLength(8);
    expect(offerRouteStop(ui, makePendingStop(9))).toBe("full");
    expect(ui.routePendingStops).toHaveLength(8);
  });
});

describe("createRouteShellPort", () => {
  it("wires routePick, routeAddStop, takePendingStops and routeStopCount to the target", () => {
    const ui = makeInboxTarget();
    const port = createRouteShellPort(ui);

    const pickCb = (): void => {};
    port.setRoutePick(pickCb);
    expect(ui.routePick).toBe(pickCb);
    port.setRoutePick(null);
    expect(ui.routePick).toBeNull();

    const addCb = (): void => {};
    port.setRouteAddStop(addCb);
    expect(ui.routeAddStop).toBe(addCb);
    port.setRouteAddStop(null);
    expect(ui.routeAddStop).toBeNull();

    const s1 = makePendingStop(1);
    const s2 = makePendingStop(2);
    offerRouteStop(ui, s1);
    offerRouteStop(ui, s2);
    expect(port.takePendingStops()).toEqual([s1, s2]);
    expect(ui.routePendingStops).toEqual([]);
    expect(port.takePendingStops()).toEqual([]);

    port.setRouteStopCount(5);
    expect(ui.routeStopCount).toBe(5);
  });
});
