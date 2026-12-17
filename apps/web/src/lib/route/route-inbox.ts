import type { PickResult } from "../engine-bridge";
import { log } from "../log";
import { MAX_ROUTE_STOPS } from "./route-persistence";

/** A stop offered by the shell (pin inspect card or search panel) before or while the route panel is active. */
export interface PendingRouteStop {
  /** Client frame F coordinates; `z` is always `null` for pin and search picks. */
  readonly point: {
    readonly mapId: number;
    readonly x: number;
    readonly y: number;
    readonly z: null;
  };
  /** Pin or search result display label, or `null`. */
  readonly label: string | null;
  /** Origin of the stop. */
  readonly source: "pin" | "search";
}

/** The shell state the route store registers with; {@link createRouteShellPort} builds it from `MapUiState`. */
export interface RouteShellPort {
  /** Register or clear the canvas pick callback used while map pick mode is active. */
  setRoutePick(callback: ((pick: PickResult) => void) | null): void;
  /** Register or clear the live stop receiver called when a pin or search result is added to the route. */
  setRouteAddStop(callback: ((stop: PendingRouteStop) => void) | null): void;
  /** Return and empty the stops queued before the route panel mounted. */
  takePendingStops(): readonly PendingRouteStop[];
  /** Publish the store's current stop count to `ui.routeStopCount`. */
  setRouteStopCount(count: number): void;
}

/** Subset of `MapUiState` touched by the route stop inbox and shell port. */
export interface RouteInboxTarget {
  /** Whether the route panel is open. */
  routeOpen: boolean;
  /** Active canvas pick callback while route pick mode is enabled. */
  routePick: ((pick: PickResult) => void) | null;
  /** Live stop receiver registered by the mounted route store, or `null`. */
  routeAddStop: ((stop: PendingRouteStop) => void) | null;
  /** Stops queued while the route panel has not yet mounted. */
  routePendingStops: readonly PendingRouteStop[];
  /** Current number of stops held by the route store. */
  routeStopCount: number;
}

/** Outcome of offering a stop to the shell inbox. */
export type OfferRouteStopResult = "added" | "queued" | "full";

/**
 * Deliver a stop from a pin or search result to the live route store, or queue it until the route panel opens.
 *
 * When `ui.routeAddStop` is registered, calls it directly (`"added"`). Otherwise queues up to {@link MAX_ROUTE_STOPS}
 * stops and sets `ui.routeOpen = true` (`"queued"`), or logs `route.inbox.full` at debug level when full (`"full"`).
 *
 * @param ui - Shell UI state hosting the route inbox fields.
 * @param stop - Stop to deliver or queue.
 * @returns `"added"`, `"queued"`, or `"full"`.
 */
export function offerRouteStop(ui: RouteInboxTarget, stop: PendingRouteStop): OfferRouteStopResult {
  if (ui.routeAddStop !== null) {
    ui.routeAddStop(stop);
    return "added";
  }
  if (ui.routePendingStops.length >= MAX_ROUTE_STOPS) {
    log.debug("route.inbox.full", { count: ui.routePendingStops.length });
    return "full";
  }
  ui.routePendingStops = [...ui.routePendingStops, stop];
  ui.routeOpen = true;
  return "queued";
}

/**
 * Build a {@link RouteShellPort} backed by `MapUiState`.
 *
 * @param ui - Shell UI state hosting the route inbox and pick fields.
 * @returns Port passed to `createRouteStore`.
 */
export function createRouteShellPort(ui: RouteInboxTarget): RouteShellPort {
  return {
    setRoutePick(callback) {
      ui.routePick = callback;
    },
    setRouteAddStop(callback) {
      ui.routeAddStop = callback;
    },
    takePendingStops() {
      const pending = ui.routePendingStops;
      ui.routePendingStops = [];
      return pending;
    },
    setRouteStopCount(count) {
      ui.routeStopCount = count;
    },
  };
}
