import { log } from "../log";

/** `localStorage` key storing the persisted route planner state. */
export const ROUTE_STORAGE_KEY = "wowmap.route";

/** Maximum number of stops accepted in persisted route state. */
export const MAX_ROUTE_STOPS = 8;

/** Maximum length in UTF-16 code units for a persisted stop label. */
export const MAX_ROUTE_STOP_LABEL_LENGTH = 200;

/** Supported route optimization variants. */
export type RouteVariant = "fastest" | "safer" | "cheapest" | "groundOnly";

/** Set of valid {@link RouteVariant} values for runtime validation. */
const VALID_VARIANTS: ReadonlySet<string> = new Set<RouteVariant>(["fastest", "safer", "cheapest", "groundOnly"]);

/** One persisted route stop in client frame F. */
export interface RouteStopV1 {
  /** Map identifier in frame F (non-negative integer). */
  readonly mapId: number;
  /** Client frame F X coordinate (north) in yards. */
  readonly x: number;
  /** Client frame F Y coordinate (west) in yards. */
  readonly y: number;
  /** Client frame F Z coordinate (up) in yards, or `null` for 2D picks. */
  readonly z: number | null;
  /** Optional display label (at most 200 characters), or `null`. */
  readonly label: string | null;
}

/** Persisted route planning toggle options. */
export interface RouteOptionsV1 {
  /** Whether to avoid steep terrain slopes. */
  readonly avoidSteep: boolean;
  /** Whether the router may use the profile's hearthstone. */
  readonly useHearthstone: boolean;
}

/** Schema version 1 of the persisted route planner state (`wowmap.route`). */
export interface RouteStateV1 {
  /** Schema version; always `1`. */
  readonly version: 1;
  /** Whether the route panel was open when last saved. */
  readonly open: boolean;
  /** Ordered stops (`0..8`). */
  readonly stops: readonly RouteStopV1[];
  /** Selected character profile id (positive integer), or `null`. */
  readonly profileId: number | null;
  /** Route planning options. */
  readonly options: RouteOptionsV1;
  /** Selected route optimization variant. */
  readonly variant: RouteVariant;
}

/**
 * Checks whether a value is a non-null, non-array plain record.
 *
 * @param value - Unknown value to test.
 * @returns `true` when `value` is an object record.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates one persisted stop entry and appends every problem found to `reasons`.
 *
 * @param entry - Raw stop value from parsed JSON.
 * @param index - Zero-based stop index for error reporting.
 * @param reasons - Aggregated list of validation reasons.
 * @returns Validated {@link RouteStopV1}, or `null` when any field is invalid.
 */
function validateStop(entry: unknown, index: number, reasons: string[]): RouteStopV1 | null {
  if (!isRecord(entry)) {
    reasons.push(`stops[${index}]:not_object`);
    return null;
  }

  let valid = true;
  const mapId = entry.mapId;
  if (typeof mapId !== "number" || !Number.isInteger(mapId) || mapId < 0) {
    reasons.push(`stops[${index}].mapId:invalid`);
    valid = false;
  }

  const x = entry.x;
  if (typeof x !== "number" || !Number.isFinite(x)) {
    reasons.push(`stops[${index}].x:not_finite`);
    valid = false;
  }

  const y = entry.y;
  if (typeof y !== "number" || !Number.isFinite(y)) {
    reasons.push(`stops[${index}].y:not_finite`);
    valid = false;
  }

  const z = entry.z;
  const isValidZ = z === null || (typeof z === "number" && Number.isFinite(z));
  if (!isValidZ) {
    reasons.push(`stops[${index}].z:invalid`);
    valid = false;
  }

  const label = entry.label;
  const isValidLabel = label === null || (typeof label === "string" && label.length <= MAX_ROUTE_STOP_LABEL_LENGTH);
  if (!isValidLabel) {
    reasons.push(`stops[${index}].label:invalid`);
    valid = false;
  }

  if (!valid) {
    return null;
  }

  return {
    mapId: mapId as number,
    x: x as number,
    y: y as number,
    z: z as number | null,
    label: label as string | null,
  };
}

/**
 * Read and validate the persisted route state from `storage`.
 *
 * Collects every validation problem before deciding the result. Returns `null` silently when the key is absent.
 * Returns `null` and logs one `route.storage.ignored` warning carrying all collected reasons when the JSON is
 * malformed, the schema version is unknown, or any field is out of range.
 *
 * @param storage - Storage backend providing `getItem`.
 * @returns The validated {@link RouteStateV1}, or `null`.
 */
export function readRouteState(storage: Pick<Storage, "getItem">): RouteStateV1 | null {
  let raw: string | null;
  try {
    raw = storage.getItem(ROUTE_STORAGE_KEY);
  } catch {
    log.warn("route.storage.ignored", { reason: "storage_read_failed", reasons: ["storage_read_failed"] });
    return null;
  }

  if (raw === null) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log.warn("route.storage.ignored", { reason: "invalid_json", reasons: ["invalid_json"] });
    return null;
  }

  if (!isRecord(parsed)) {
    log.warn("route.storage.ignored", { reason: "not_object", reasons: ["not_object"] });
    return null;
  }

  const reasons: string[] = [];

  if (parsed.version !== 1) {
    reasons.push("unknown_version");
  }

  if (typeof parsed.open !== "boolean") {
    reasons.push("open:not_boolean");
  }

  const validatedStops: RouteStopV1[] = [];
  if (!Array.isArray(parsed.stops)) {
    reasons.push("stops:not_array");
  } else {
    if (parsed.stops.length > MAX_ROUTE_STOPS) {
      reasons.push("stops:too_many");
    }
    const inspectCount = Math.min(parsed.stops.length, MAX_ROUTE_STOPS);
    for (let i = 0; i < inspectCount; i += 1) {
      const stop = validateStop(parsed.stops[i], i, reasons);
      if (stop !== null) {
        validatedStops.push(stop);
      }
    }
  }

  const profileId = parsed.profileId;
  const isValidProfileId =
    profileId === null || (typeof profileId === "number" && Number.isInteger(profileId) && profileId > 0);
  if (!isValidProfileId) {
    reasons.push("profileId:invalid");
  }

  let validatedOptions: RouteOptionsV1 | null = null;
  if (!isRecord(parsed.options)) {
    reasons.push("options:not_object");
  } else {
    const avoidSteep = parsed.options.avoidSteep;
    const useHearthstone = parsed.options.useHearthstone;
    if (typeof avoidSteep !== "boolean") {
      reasons.push("options.avoidSteep:not_boolean");
    }
    if (typeof useHearthstone !== "boolean") {
      reasons.push("options.useHearthstone:not_boolean");
    }
    if (typeof avoidSteep === "boolean" && typeof useHearthstone === "boolean") {
      validatedOptions = { avoidSteep, useHearthstone };
    }
  }

  const variant = parsed.variant;
  if (typeof variant !== "string" || !VALID_VARIANTS.has(variant)) {
    reasons.push("variant:invalid");
  }

  if (reasons.length > 0 || validatedOptions === null) {
    log.warn("route.storage.ignored", { reason: reasons.join("; "), reasons });
    return null;
  }

  const result: RouteStateV1 = {
    version: 1,
    open: parsed.open as boolean,
    stops: validatedStops,
    profileId: profileId as number | null,
    options: validatedOptions,
    variant: variant as RouteVariant,
  };
  return result;
}

/**
 * Persist a validated route state to `storage` under {@link ROUTE_STORAGE_KEY}.
 *
 * Storage errors (such as quota exceeded or disabled storage) are logged and swallowed so the UI keeps working.
 *
 * @param storage - Storage backend providing `setItem`.
 * @param state - Route state snapshot to serialize and store.
 */
export function writeRouteState(storage: Pick<Storage, "setItem">, state: RouteStateV1): void {
  try {
    storage.setItem(ROUTE_STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    log.warn("route.storage.write_failed", { err: error });
  }
}
