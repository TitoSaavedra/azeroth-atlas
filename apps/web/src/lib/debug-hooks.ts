/**
 * Optional `window.__wowmapDebug` global installed only when `?debug=route` or `?debug=walkability` is present.
 *
 * Shell code: imports no engine or flush-probe values so the shell bundle stays minimal and allocation-free when no
 * debug flag is set.
 */
import type { DebugCounters, LayerDebugFlags, RouteFlushReport, WalkabilityAtResult } from "./engine-bridge";

/** Minimal bridge surface consumed by {@link installDebugHooks}. */
export interface DebugHooksBridge {
  /** Read current engine counters by dotted name. */
  counters(): DebugCounters;
  /** Run the route flush probe (`?debug=route`). */
  probeRouteFlush(max?: number): Promise<RouteFlushReport>;
  /** Inspect walkability class at device pixel `(pxX, pxY)` (`?debug=walkability`). */
  walkabilityAt(pxX: number, pxY: number): Promise<WalkabilityAtResult>;
}

/** Public shape of `window.__wowmapDebug` when at least one debug flag is active. */
export interface WowmapDebugApi {
  /** Engine counters keyed by dotted name (matching `FpsBadge`). */
  readonly counters: () => DebugCounters;
  /** Route flush probe; present only when `?debug=route` is set. */
  readonly probeRouteFlush?: (max?: number) => Promise<RouteFlushReport>;
  /** Walkability pixel probe; present only when `?debug=walkability` is set. */
  readonly walkabilityAt?: (pxX: number, pxY: number) => Promise<WalkabilityAtResult>;
}

/** Target global object (such as `window`) on which `__wowmapDebug` is installed. */
export interface DebugHooksTarget {
  /** Optional debug API handle. */
  __wowmapDebug?: WowmapDebugApi;
}

/**
 * Installs `target.__wowmapDebug` when at least one overlay debug flag (`route` or `walkability`) is enabled.
 *
 * When neither flag is set, does nothing and allocates nothing. When enabled, exposes `counters()` plus only the
 * probe method(s) corresponding to the enabled flag(s).
 *
 * @param target - Global object (typically `window`).
 * @param bridge - Active {@link DebugHooksBridge} instance.
 * @param flags - Debug flags parsed at boot via `readDebugFlags`.
 */
export function installDebugHooks(target: DebugHooksTarget, bridge: DebugHooksBridge, flags: LayerDebugFlags): void {
  const hasRoute = flags.route === true;
  const hasWalkability = flags.walkability === true;
  if (!hasRoute && !hasWalkability) {
    return;
  }

  const api: WowmapDebugApi = {
    counters: () => bridge.counters(),
    ...(hasRoute ? { probeRouteFlush: (max?: number) => bridge.probeRouteFlush(max) } : {}),
    ...(hasWalkability ? { walkabilityAt: (pxX: number, pxY: number) => bridge.walkabilityAt(pxX, pxY) } : {}),
  };
  target.__wowmapDebug = api;
}
