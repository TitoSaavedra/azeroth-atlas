import {
  ApiError,
  NetworkError,
  isAbortError,
  type ApiClient,
  type RouteRequestDto,
  type RouteResponseDto,
  type VariantKind,
} from "@wowmap/api-client";
import type { EngineBridge, PickResult } from "../engine-bridge";
import { log } from "../log";
import { toOverlayInput } from "./route-geometry";
import type { PendingRouteStop, RouteShellPort } from "./route-inbox";
import { errorMessage, type RouteMessage } from "./route-messages";
import { MAX_ROUTE_STOPS, readRouteState, writeRouteState, type RouteStateV1 } from "./route-persistence";

export type { RouteMessage } from "./route-messages";
export type { PendingRouteStop, RouteShellPort } from "./route-inbox";

/** Debounce interval in milliseconds for route requests and persisted state writes. */
const ROUTE_DEBOUNCE_MS = 300;

/** One stop as the panel holds it. Coordinates are frame F. */
export interface RouteStop {
  /** Local id (`crypto.randomUUID()`), never sent. */
  readonly id: string;
  /** Client frame F coordinates (`z` is `null` unless the user picked a floor alternative). */
  readonly point: {
    readonly mapId: number;
    readonly x: number;
    readonly y: number;
    readonly z: number | null;
  };
  /** Pin or search name; `null` for a map click. */
  readonly label: string | null;
  /** Origin of the stop. */
  readonly source: "map" | "pin" | "search" | "restored";
}

/** Panel status. */
export type RouteStatus = "idle" | "requesting" | "ready" | "error";

/** What the store needs from the outside; every member is a boundary (tests pass fakes). */
export interface RouteStoreDeps {
  /** API client exposing `route`. */
  readonly client: Pick<ApiClient, "route">;
  /** Engine bridge route and coordinate-conversion methods. */
  readonly bridge: Pick<
    EngineBridge,
    "setRoute" | "setRouteHover" | "setRouteSelection" | "flyToRouteLeg" | "toClientPoint"
  >;
  /** Persistence backend (`localStorage` in production). */
  readonly storage: Pick<Storage, "getItem" | "setItem">;
  /** Shell state port for pick mode, stop inbox and stop count. */
  readonly shell: RouteShellPort;
  /** Shows a route-catalogue message as a toast (the panel passes `toast` plus `tr`). */
  readonly notify: (message: RouteMessage) => void;
  /** Shows the shell toast `route.error.outsideMap`. */
  readonly onOutsideMap: () => void;
  /** Clock in milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Timer scheduler; defaults to `globalThis.setTimeout`. */
  readonly setTimeout?: (run: () => void, ms: number) => unknown;
  /** Timer canceller; defaults to `globalThis.clearTimeout`. */
  readonly clearTimeout?: (handle: unknown) => void;
}

/** Route panel state. Every mutation of stops, options or profile re-requests (debounced) when 2 or more stops exist. */
export interface RouteStore {
  /** Ordered stops (`0..8`). */
  readonly stops: readonly RouteStop[];
  /** Current request lifecycle status. */
  readonly status: RouteStatus;
  /** Last 200 body; `$state.raw`. `null` before the first success and after a hard error. */
  readonly response: RouteResponseDto | null;
  /** Currently selected route variant. */
  readonly selectedVariant: VariantKind;
  /** Zero-based index of the hovered leg, or `null`. */
  readonly hoveredLeg: number | null;
  /** Zero-based index of the selected leg, or `null`. */
  readonly selectedLeg: number | null;
  /** Error of the last request, mapped (3.9); `null` on success. */
  readonly error: RouteMessage | null;
  /** Stop indexes the last error points at (`stop_unwalkable`, `map_not_baked`); empty otherwise. */
  readonly errorStops: readonly number[];
  /** Whether clicking the map adds a stop instead of inspecting. */
  readonly pickMode: boolean;
  /** Route planning toggle switches. */
  readonly options: { readonly avoidSteep: boolean; readonly useHearthstone: boolean };
  /** Selected character profile id, or `null` to use the server default. */
  readonly profileId: number | null;
  /** Leg indexes skipped by the overlay because their map is not placed on the grid. */
  readonly skippedLegs: readonly number[];
  /** Whether the current error supports a Retry action. */
  readonly retryable: boolean;
  /**
   * Add a stop at the end or at index `at`. At 8 stops, adds nothing and notifies `route.stops.limit`.
   *
   * @param stop - Stop data without local id.
   * @param at - Optional insertion index.
   */
  addStop(stop: Omit<RouteStop, "id">, at?: number): void;
  /**
   * Remove a stop by local id.
   *
   * @param id - Local stop id.
   * @throws {RangeError} When `id` does not match any stop.
   */
  removeStop(id: string): void;
  /**
   * Move a stop to a new zero-based index.
   *
   * @param id - Local stop id.
   * @param to - Target zero-based index (`0..stops.length - 1`).
   * @throws {RangeError} When `id` is unknown or `to` is out of range.
   */
  moveStop(id: string, to: number): void;
  /** Reverse the current stop order. */
  reverse(): void;
  /** Remove all stops and clear the route overlay. */
  clear(): void;
  /**
   * Set a stop's floor height to one of its `alternatives`, or `null` for automatic top floor.
   *
   * @param id - Local stop id.
   * @param z - Finite floor height in yards, or `null`.
   * @throws {RangeError} Unknown id or non-finite `z`.
   */
  chooseFloor(id: string, z: number | null): void;
  /**
   * Select a route variant and redraw the overlay if a response is present.
   *
   * @param kind - Variant kind to display.
   */
  selectVariant(kind: VariantKind): void;
  /**
   * Highlight a leg as hovered on the map, or clear hover with `null`.
   *
   * @param index - Zero-based leg index, or `null`.
   */
  hoverLeg(index: number | null): void;
  /**
   * Select a leg on the map and fly the camera to it, or clear selection with `null`.
   *
   * @param index - Zero-based leg index, or `null`.
   */
  selectLeg(index: number | null): void;
  /**
   * Enable or disable map pick mode for adding stops by clicking the canvas.
   *
   * @param on - Whether pick mode should be active.
   */
  setPickMode(on: boolean): void;
  /**
   * Toggle one route planning option and trigger a debounced re-request when 2+ stops exist.
   *
   * @param name - Option key (`"avoidSteep"` or `"useHearthstone"`).
   * @param value - New boolean value.
   */
  setOption(name: "avoidSteep" | "useHearthstone", value: boolean): void;
  /**
   * Select a character profile id (`null` uses the server default) and trigger a debounced re-request.
   *
   * @param id - Profile id, or `null`.
   */
  selectProfile(id: number | null): void;
  /** Re-send the last route request immediately (used by Retry on transient errors). */
  retry(): void;
  /** Cancel the request in flight and the debounce timer, unregister shell callbacks, clear the map and persist `open: false`. */
  dispose(): void;
}

/**
 * Recognise a `RouteInputError` thrown by `EngineBridge.setRoute` without importing `@wowmap/engine` as a value.
 *
 * @param value - Caught error value.
 * @returns `true` when `value` has `name === "RouteInputError"` and an array `problems` field.
 */
function isRouteInputError(value: unknown): value is Error & { readonly problems: readonly unknown[] } {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    value.name === "RouteInputError" &&
    "problems" in value &&
    Array.isArray(value.problems)
  );
}

/**
 * Build a {@link RouteStore} backed by injected boundary dependencies.
 *
 * Restores persisted state via `readRouteState`, drains queued stops from `deps.shell`, registers the live stop
 * receiver, persists `open: true`, and requests a route whenever 2 or more stops are present.
 *
 * @param deps - External boundaries (API client, engine bridge, storage, shell port, notifications, timers).
 * @returns Reactive {@link RouteStore}.
 */
export function createRouteStore(deps: RouteStoreDeps): RouteStore {
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? ((run: () => void, ms: number) => globalThis.setTimeout(run, ms));
  const cancelTimer =
    deps.clearTimeout ??
    ((handle: unknown) => {
      globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
    });

  // Lifecycle boot: restore persisted state and drain pending inbox stops before initializing reactive state.
  const restored = readRouteState(deps.storage);
  const initialStops: RouteStop[] =
    restored !== null
      ? restored.stops.map((stop) => ({
          id: crypto.randomUUID(),
          point: {
            mapId: stop.mapId,
            x: stop.x,
            y: stop.y,
            z: stop.z,
          },
          label: stop.label,
          source: "restored",
        }))
      : [];
  const initialOptions: { readonly avoidSteep: boolean; readonly useHearthstone: boolean } =
    restored !== null
      ? {
          avoidSteep: restored.options.avoidSteep,
          useHearthstone: restored.options.useHearthstone,
        }
      : { avoidSteep: false, useHearthstone: true };
  const initialProfileId: number | null = restored !== null ? restored.profileId : null;
  const initialVariant: VariantKind = restored !== null ? restored.variant : "fastest";

  const pending = deps.shell.takePendingStops();
  let hitBootLimit = false;
  for (const item of pending) {
    if (initialStops.length >= MAX_ROUTE_STOPS) {
      hitBootLimit = true;
      break;
    }
    initialStops.push({
      id: crypto.randomUUID(),
      point: {
        mapId: item.point.mapId,
        x: item.point.x,
        y: item.point.y,
        z: item.point.z,
      },
      label: item.label,
      source: item.source,
    });
  }

  let stops = $state.raw<readonly RouteStop[]>(initialStops);
  let status = $state<RouteStatus>("idle");
  let response = $state.raw<RouteResponseDto | null>(null);
  let selectedVariant = $state<VariantKind>(initialVariant);
  let hoveredLeg = $state<number | null>(null);
  let selectedLeg = $state<number | null>(null);
  let error = $state.raw<RouteMessage | null>(null);
  let errorStops = $state.raw<readonly number[]>([]);
  let pickMode = $state(false);
  let options = $state.raw<{ readonly avoidSteep: boolean; readonly useHearthstone: boolean }>(initialOptions);
  let profileId = $state<number | null>(initialProfileId);
  let skippedLegs = $state.raw<readonly number[]>([]);
  let retryable = $state(false);

  let debounceHandle: unknown = null;
  let pendingRequest = false;
  let inFlight: AbortController | null = null;
  let disposed = false;

  /**
   * Cancel the active debounce timer, if any.
   */
  function clearDebounce(): void {
    if (debounceHandle !== null) {
      cancelTimer(debounceHandle);
      debounceHandle = null;
    }
    pendingRequest = false;
  }

  /**
   * Abort the active route request, if any.
   */
  function abortInFlight(): void {
    if (inFlight !== null) {
      inFlight.abort();
      inFlight = null;
    }
  }

  /**
   * Serialize and save the current persisted route state fields.
   *
   * @param open - Whether the route panel is open.
   */
  function persist(open: boolean): void {
    const snapshot: RouteStateV1 = {
      version: 1,
      open,
      stops: stops.map((stop) => ({
        mapId: stop.point.mapId,
        x: stop.point.x,
        y: stop.point.y,
        z: stop.point.z,
        label: stop.label,
      })),
      profileId,
      options: {
        avoidSteep: options.avoidSteep,
        useHearthstone: options.useHearthstone,
      },
      variant: selectedVariant,
    };
    writeRouteState(deps.storage, snapshot);
  }

  /**
   * Build the `POST /api/route` request body from current store state.
   *
   * @returns Serialisable {@link RouteRequestDto}.
   */
  function buildRequestBody(): RouteRequestDto {
    const body: RouteRequestDto = {
      version: 1,
      stops: stops.map((stop) => ({
        mapId: stop.point.mapId,
        x: stop.point.x,
        y: stop.point.y,
        z: stop.point.z,
      })),
      ...(profileId !== null ? { profileId } : {}),
      options: {
        avoidSteep: options.avoidSteep,
        useHearthstone: options.useHearthstone,
      },
    };
    return body;
  }

  /**
   * Push the selected variant's geometry to the engine bridge, handling `RouteInputError` without clearing cards.
   *
   * @param res - Latest 200 route response.
   * @param kind - Variant kind to draw.
   * @throws {unknown} Rethrows unexpected non-`RouteInputError` failures from `bridge.setRoute`.
   */
  function applyOverlay(res: RouteResponseDto, kind: VariantKind): void {
    const overlayInput = toOverlayInput(res, kind);
    if (overlayInput === null) {
      deps.bridge.setRoute(null);
      skippedLegs = [];
      return;
    }
    try {
      const result = deps.bridge.setRoute(overlayInput);
      skippedLegs = result.skippedLegs;
    } catch (overlayError: unknown) {
      if (isRouteInputError(overlayError)) {
        log.warn("route.overlay.rejected", { problems: overlayError.problems.length });
        deps.bridge.setRoute(null);
        skippedLegs = [];
        return;
      }
      throw overlayError;
    }
  }

  /**
   * Dispatch a `POST /api/route` call immediately, cancelling any previous timer or in-flight request.
   *
   * @param body - Request payload to send.
   */
  function sendRequest(body: RouteRequestDto): void {
    clearDebounce();
    abortInFlight();
    if (disposed) {
      return;
    }
    const controller = new AbortController();
    inFlight = controller;
    status = "requesting";
    error = null;
    errorStops = [];
    retryable = false;
    const startedAt = now();

    deps.client
      .route(body, { signal: controller.signal })
      .then((res) => {
        if (disposed || controller.signal.aborted || inFlight !== controller) {
          return;
        }
        inFlight = null;

        const responseVersion: unknown = (res as { readonly version?: unknown }).version;
        if (responseVersion !== 1) {
          log.warn("route.response.version_unknown", { version: responseVersion });
          response = null;
          skippedLegs = [];
          hoveredLeg = null;
          selectedLeg = null;
          deps.bridge.setRoute(null);
          status = "error";
          error = {
            key: "route.error.generic",
            params: {
              code:
                typeof responseVersion === "number" || typeof responseVersion === "string"
                  ? String(responseVersion)
                  : "unknown",
            },
          };
          errorStops = [];
          retryable = false;
          return;
        }

        const durationMs = Math.max(0, Math.round(now() - startedAt));
        log.info("route.request.finished", {
          request_id: res.requestId,
          stops: res.stops.length,
          variants: res.variants.length,
          duration_ms: durationMs,
        });

        const hasSelected = res.variants.some((variant) => variant.kind === selectedVariant);
        if (!hasSelected) {
          selectedVariant = "fastest";
          persist(true);
        }

        response = res;
        status = "ready";
        error = null;
        errorStops = [];
        retryable = false;
        hoveredLeg = null;
        selectedLeg = null;
        applyOverlay(res, selectedVariant);
      })
      .catch((caught: unknown) => {
        if (disposed || controller.signal.aborted || isAbortError(caught)) {
          return;
        }
        if (inFlight === controller) {
          inFlight = null;
        }

        const isApi = caught instanceof ApiError;
        const isNet = caught instanceof NetworkError;
        const code = isApi ? caught.code : isNet ? "network" : "unknown";
        const httpStatus = isApi ? caught.status : null;
        const requestId = isApi ? caught.requestId : null;

        if (isApi && caught.code === "invalid_request") {
          const paths = caught.details
            .map((detail) => (typeof detail.path === "string" ? detail.path : ""))
            .filter((path) => path.length > 0);
          log.warn("route.request.failed", {
            code,
            http_status: httpStatus,
            request_id: requestId,
            paths,
          });
        } else {
          log.warn("route.request.failed", {
            code,
            http_status: httpStatus,
            request_id: requestId,
          });
        }

        const mapped = errorMessage(caught);
        response = null;
        skippedLegs = [];
        hoveredLeg = null;
        selectedLeg = null;
        deps.bridge.setRoute(null);
        status = "error";
        error = mapped.message;
        errorStops = mapped.stops;
        retryable = mapped.retryable;
      });
  }

  /**
   * Schedule a debounced persistence write and (when 2+ stops exist) route request.
   */
  function schedulePersistAndRequest(): void {
    clearDebounce();
    if (disposed) {
      return;
    }
    if (stops.length < 2) {
      abortInFlight();
      response = null;
      skippedLegs = [];
      hoveredLeg = null;
      selectedLeg = null;
      error = null;
      errorStops = [];
      retryable = false;
      status = "idle";
      deps.bridge.setRoute(null);
      debounceHandle = scheduleTimer(() => {
        debounceHandle = null;
        if (!disposed) {
          persist(true);
        }
      }, ROUTE_DEBOUNCE_MS);
      return;
    }

    abortInFlight();
    pendingRequest = true;
    debounceHandle = scheduleTimer(() => {
      debounceHandle = null;
      pendingRequest = false;
      if (disposed) {
        return;
      }
      persist(true);
      sendRequest(buildRequestBody());
    }, ROUTE_DEBOUNCE_MS);
  }

  /**
   * Schedule a debounced persistence write only (used for variant selection, which does not re-request).
   * Preserves any already-scheduled route request so changing a variant during a debounce window does not drop it.
   */
  function schedulePersistOnly(): void {
    if (disposed) {
      return;
    }
    if (pendingRequest) {
      schedulePersistAndRequest();
      return;
    }
    clearDebounce();
    debounceHandle = scheduleTimer(() => {
      debounceHandle = null;
      if (!disposed) {
        persist(true);
      }
    }, ROUTE_DEBOUNCE_MS);
  }

  /**
   * Handle a map canvas click while pick mode is active.
   *
   * @param pick - GPU pick result from the map canvas.
   */
  function handleMapPick(pick: PickResult): void {
    const x = pick.surface !== null ? pick.surface.x : pick.worldX;
    const y = pick.surface !== null ? pick.surface.y : pick.worldY;
    const clientPoint = deps.bridge.toClientPoint(x, y);
    if (clientPoint === null) {
      deps.onOutsideMap();
      return;
    }
    store.addStop({
      point: {
        mapId: clientPoint.mapId,
        x: clientPoint.x,
        y: clientPoint.y,
        z: null,
      },
      label: null,
      source: "map",
    });
  }

  const store: RouteStore = {
    get stops() {
      return stops;
    },
    get status() {
      return status;
    },
    get response() {
      return response;
    },
    get selectedVariant() {
      return selectedVariant;
    },
    get hoveredLeg() {
      return hoveredLeg;
    },
    get selectedLeg() {
      return selectedLeg;
    },
    get error() {
      return error;
    },
    get errorStops() {
      return errorStops;
    },
    get pickMode() {
      return pickMode;
    },
    get options() {
      return options;
    },
    get profileId() {
      return profileId;
    },
    get skippedLegs() {
      return skippedLegs;
    },
    get retryable() {
      return retryable;
    },

    addStop(stop, at) {
      if (stops.length >= MAX_ROUTE_STOPS) {
        deps.notify({ key: "route.stops.limit", params: {} });
        return;
      }
      const nextStop: RouteStop = {
        id: crypto.randomUUID(),
        point: {
          mapId: stop.point.mapId,
          x: stop.point.x,
          y: stop.point.y,
          z: stop.point.z,
        },
        label: stop.label,
        source: stop.source,
      };
      const next = [...stops];
      if (at === undefined) {
        next.push(nextStop);
      } else {
        const clamped = Math.max(0, Math.min(next.length, Math.trunc(at)));
        next.splice(clamped, 0, nextStop);
      }
      stops = next;
      deps.shell.setRouteStopCount(stops.length);
      schedulePersistAndRequest();
    },

    removeStop(id) {
      const index = stops.findIndex((stop) => stop.id === id);
      if (index === -1) {
        throw new RangeError(`unknown stop id: ${id}`);
      }
      stops = [...stops.slice(0, index), ...stops.slice(index + 1)];
      deps.shell.setRouteStopCount(stops.length);
      schedulePersistAndRequest();
    },

    moveStop(id, to) {
      const index = stops.findIndex((stop) => stop.id === id);
      if (index === -1) {
        throw new RangeError(`unknown stop id: ${id}`);
      }
      if (!Number.isInteger(to) || to < 0 || to >= stops.length) {
        throw new RangeError(`target index out of range: ${String(to)}`);
      }
      if (index === to) {
        return;
      }
      const next = [...stops];
      const [moved] = next.splice(index, 1);
      if (moved !== undefined) {
        next.splice(to, 0, moved);
      }
      stops = next;
      schedulePersistAndRequest();
    },

    reverse() {
      if (stops.length < 2) {
        return;
      }
      stops = [...stops].reverse();
      schedulePersistAndRequest();
    },

    clear() {
      stops = [];
      deps.shell.setRouteStopCount(0);
      schedulePersistAndRequest();
    },

    chooseFloor(id, z) {
      const index = stops.findIndex((stop) => stop.id === id);
      if (index === -1) {
        throw new RangeError(`unknown stop id: ${id}`);
      }
      if (z !== null && (typeof z !== "number" || !Number.isFinite(z))) {
        throw new RangeError(`floor height z must be finite or null, got ${String(z)}`);
      }
      const existing = stops[index];
      if (existing === undefined) {
        throw new RangeError(`unknown stop id: ${id}`);
      }
      const updated: RouteStop = {
        ...existing,
        point: {
          ...existing.point,
          z,
        },
      };
      const next = [...stops];
      next[index] = updated;
      stops = next;
      schedulePersistAndRequest();
    },

    selectVariant(kind) {
      selectedVariant = kind;
      hoveredLeg = null;
      selectedLeg = null;
      deps.bridge.setRouteHover(null);
      deps.bridge.setRouteSelection(null);
      if (response !== null) {
        applyOverlay(response, kind);
      }
      schedulePersistOnly();
    },

    hoverLeg(index) {
      hoveredLeg = index;
      deps.bridge.setRouteHover(index);
    },

    selectLeg(index) {
      selectedLeg = index;
      deps.bridge.setRouteSelection(index);
      if (index !== null) {
        void deps.bridge.flyToRouteLeg(index);
      }
    },

    setPickMode(on) {
      pickMode = on;
      deps.shell.setRoutePick(on ? handleMapPick : null);
    },

    setOption(name, value) {
      if (options[name] === value) {
        return;
      }
      options = { ...options, [name]: value };
      schedulePersistAndRequest();
    },

    selectProfile(id) {
      if (profileId === id) {
        return;
      }
      profileId = id;
      schedulePersistAndRequest();
    },

    retry() {
      if (disposed || stops.length < 2) {
        return;
      }
      if (debounceHandle !== null) {
        persist(true);
      }
      sendRequest(buildRequestBody());
    },

    dispose() {
      disposed = true;
      clearDebounce();
      abortInFlight();
      pickMode = false;
      deps.shell.setRoutePick(null);
      deps.shell.setRouteAddStop(null);
      deps.shell.setRouteStopCount(0);
      deps.bridge.setRoute(null);
      persist(false);
    },
  };

  if (hitBootLimit) {
    deps.notify({ key: "route.stops.limit", params: {} });
  }

  deps.shell.setRouteStopCount(initialStops.length);
  deps.shell.setRouteAddStop((pendingStop: PendingRouteStop) => {
    store.addStop(pendingStop);
  });
  persist(true);

  if (initialStops.length >= 2) {
    schedulePersistAndRequest();
  }

  return store;
}
