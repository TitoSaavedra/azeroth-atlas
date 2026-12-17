import type { ErrorDetail } from "../http/error-body.js";

/** The four route variants, in the order the response lists them. */
export const VARIANT_ORDER = ["fastest", "safer", "cheapest", "groundOnly"] as const;

/** One route variant. */
export type VariantKind = (typeof VARIANT_ORDER)[number];

const MAX_MAP_ID = 2 ** 31 - 1;
const MAX_COORDINATE = 20_000;
const MIN_STOPS = 2;
const MAX_STOPS = 8;
const MAX_DENSIFY_YD = 50;
const MIN_DENSIFY_YD = 2;
const DEFAULT_DENSIFY_YD = 4;

/** Validated public body, with defaults applied; `overrides` is passed on unparsed. */
export interface ValidRouteRequest {
  stops: { mapId: number; x: number; y: number; z: number | null }[];
  profileId: number | undefined;
  overrides: unknown;
  options: { variants: VariantKind[]; avoidSteep: boolean; useHearthstone: boolean; densifyYd: number };
}

/**
 * Tell whether a value is a plain JSON object (not null, not an array).
 *
 * @param value - Any value.
 * @returns True for a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check one coordinate (`x` or `y`): a finite number with an absolute value of at most 20,000.
 *
 * @param value - The raw field.
 * @param path - Dotted path of the field.
 * @param problems - Collector the problem is pushed to.
 * @returns The number when valid, else undefined.
 */
function checkCoordinate(value: unknown, path: string, problems: ErrorDetail[]): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    problems.push({ path, problem: "type" });
    return undefined;
  }
  if (Math.abs(value) > MAX_COORDINATE) {
    problems.push({ path, problem: "range" });
    return undefined;
  }
  return value;
}

/**
 * Check one stop.
 *
 * @param raw - The raw stop.
 * @param index - Its index in `stops`.
 * @param problems - Collector the problems are pushed to.
 * @returns The stop when valid, else undefined.
 */
function checkStop(
  raw: unknown,
  index: number,
  problems: ErrorDetail[],
): ValidRouteRequest["stops"][number] | undefined {
  const base = `stops.${String(index)}`;
  if (!isRecord(raw)) {
    problems.push({ path: base, problem: "type" });
    return undefined;
  }
  const before = problems.length;
  let mapId: number | undefined;
  const rawMapId = raw["mapId"];
  if (typeof rawMapId !== "number" || !Number.isInteger(rawMapId)) {
    problems.push({ path: `${base}.mapId`, problem: "type" });
  } else if (rawMapId < 0 || rawMapId > MAX_MAP_ID) {
    problems.push({ path: `${base}.mapId`, problem: "range" });
  } else {
    mapId = rawMapId;
  }
  const x = checkCoordinate(raw["x"], `${base}.x`, problems);
  const y = checkCoordinate(raw["y"], `${base}.y`, problems);
  const rawZ = raw["z"];
  let z: number | null = null;
  if (rawZ !== undefined && rawZ !== null) {
    if (typeof rawZ !== "number" || !Number.isFinite(rawZ)) {
      problems.push({ path: `${base}.z`, problem: "type" });
    } else {
      z = rawZ;
    }
  }

  if (problems.length > before || mapId === undefined || x === undefined || y === undefined) {
    return undefined;
  }
  return { mapId, x, y, z };
}

/**
 * Check `options` and apply its defaults.
 *
 * @param raw - The raw `options` field.
 * @param problems - Collector the problems are pushed to.
 * @returns The options with defaults applied (meaningful only when no problem was added).
 */
function checkOptions(raw: unknown, problems: ErrorDetail[]): ValidRouteRequest["options"] {
  const options: ValidRouteRequest["options"] = {
    variants: [...VARIANT_ORDER],
    avoidSteep: false,
    useHearthstone: true,
    densifyYd: DEFAULT_DENSIFY_YD,
  };
  if (raw === undefined) {
    return options;
  }
  if (!isRecord(raw)) {
    problems.push({ path: "options", problem: "type" });
    return options;
  }

  const variants = raw["variants"];
  if (variants !== undefined) {
    if (!Array.isArray(variants)) {
      problems.push({ path: "options.variants", problem: "type" });
    } else {
      const seen = new Set<string>();
      variants.forEach((item: unknown, index) => {
        if (typeof item === "string" && (VARIANT_ORDER as readonly string[]).includes(item)) {
          seen.add(item);
        } else {
          problems.push({ path: `options.variants.${String(index)}`, problem: "enum" });
        }
      });
      if (variants.length === 0) {
        problems.push({ path: "options.variants", problem: "length" });
      }
      options.variants = VARIANT_ORDER.filter((kind) => seen.has(kind));
    }
  }

  for (const key of ["avoidSteep", "useHearthstone"] as const) {
    const value = raw[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value === "boolean") {
      options[key] = value;
    } else {
      problems.push({ path: `options.${key}`, problem: "type" });
    }
  }

  const densify = raw["densifyYd"];
  if (densify !== undefined) {
    if (typeof densify !== "number" || !Number.isFinite(densify)) {
      problems.push({ path: "options.densifyYd", problem: "type" });
    } else if (densify !== 0 && (densify < MIN_DENSIFY_YD || densify > MAX_DENSIFY_YD)) {
      problems.push({ path: "options.densifyYd", problem: "range" });
    } else {
      options.densifyYd = densify;
    }
  }
  return options;
}

/**
 * Pure validation of the P1 body (`docs/route-api.md`, "Public request"). `version` is checked first.
 * Every problem of the other fields is collected and returned together.
 *
 * @param body - The parsed JSON body, of any type.
 * @returns `{ value }` with defaults applied; `{ version }` when `version` is a number other than 1 (E2); or
 *   `{ details }` with every problem (E1). Never throws.
 */
export function validateRouteRequest(
  body: unknown,
): { value: ValidRouteRequest } | { version: unknown } | { details: ErrorDetail[] } {
  if (!isRecord(body)) {
    return { details: [{ path: "", problem: "type" }] };
  }
  const version = body["version"];
  if (typeof version === "number" && version !== 1) {
    return { version };
  }

  const problems: ErrorDetail[] = [];
  if (version === undefined) {
    problems.push({ path: "version", problem: "required" });
  } else if (version !== 1) {
    problems.push({ path: "version", problem: "type" });
  }

  const stops: ValidRouteRequest["stops"] = [];
  const rawStops = body["stops"];
  if (rawStops === undefined) {
    problems.push({ path: "stops", problem: "required" });
  } else if (!Array.isArray(rawStops)) {
    problems.push({ path: "stops", problem: "type" });
  } else {
    if (rawStops.length < MIN_STOPS || rawStops.length > MAX_STOPS) {
      problems.push({ path: "stops", problem: "length" });
    }
    rawStops.forEach((raw: unknown, index) => {
      const stop = checkStop(raw, index, problems);
      if (stop !== undefined) {
        stops.push(stop);
      }
    });
  }

  let profileId: number | undefined;
  const rawProfileId = body["profileId"];
  if (rawProfileId !== undefined) {
    if (typeof rawProfileId !== "number" || !Number.isInteger(rawProfileId)) {
      problems.push({ path: "profileId", problem: "type" });
    } else if (rawProfileId < 1 || !Number.isSafeInteger(rawProfileId)) {
      problems.push({ path: "profileId", problem: "range" });
    } else {
      profileId = rawProfileId;
    }
  }

  const options = checkOptions(body["options"], problems);
  if (problems.length > 0) {
    return { details: problems };
  }
  return { value: { stops, profileId, overrides: body["overrides"], options } };
}
