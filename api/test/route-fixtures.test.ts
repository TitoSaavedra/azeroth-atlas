import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const FIXTURE_DIR = new URL("./fixtures/route/", import.meta.url);

const LEG_MODES = [
  "walk",
  "swim",
  "steep",
  "flight",
  "boat",
  "zeppelin",
  "tram",
  "elevator",
  "portal",
  "crossing",
  "hearthstone",
];
const WARNING_CODES = [
  "high_level_zone",
  "enemy_hub",
  "zone_level_unknown",
  "approximate_long_route",
  "transport_data_missing",
  "tiles_missing",
  "search_capped",
  "hearthstone_bind_missing",
  "hearthstone_bind_unreachable",
];
const LEG_WARNING_CODES = [
  "high_level_zone",
  "enemy_hub",
  "zone_level_unknown",
  "approximate_long_route",
  "tiles_missing",
  "search_capped",
];
const RESPONSE_WARNING_CODES = [
  "hearthstone_bind_missing",
  "hearthstone_bind_unreachable",
  "transport_data_missing",
  "tiles_missing",
];
const UNAVAILABLE_CODES = ["unreachable_by_ground", "no_danger_on_fastest", "no_safer_route", "not_requested"];
const GEOMETRIES = ["path", "straight", "points"];
const TRANSPORT_KINDS = ["flight", "route", "elevator", "hearthstone"];
const VARIANT_ORDER = ["fastest", "safer", "cheapest", "groundOnly"];
const RIDE_MODES = ["boat", "zeppelin", "tram", "crossing"];
const WARNING_KEYS = [
  "code",
  "fromIndex",
  "toIndex",
  "areaId",
  "areaName",
  "zoneMinLevel",
  "playerLevel",
  "levelIsEstimated",
  "hubFaction",
  "gapRatio",
  "mapId",
].sort();

const ERROR_TABLE: Record<string, { status: number; message: string }> = {
  invalid_request: { status: 400, message: "The route request is invalid." },
  unsupported_version: { status: 400, message: "The route request version is not supported." },
  profile_not_found: { status: 404, message: "The profile does not exist." },
  payload_too_large: { status: 413, message: "The request body is larger than 64 KiB." },
  stop_unwalkable: { status: 422, message: "A stop is farther than 40 yards from walkable ground." },
  unreachable: { status: 422, message: "No route connects the stops." },
  map_not_baked: { status: 422, message: "A stop is on a map without navigation data." },
  route_too_large: { status: 422, message: "The route needs more navigation tiles than the router can hold." },
  navmesh_unavailable: { status: 503, message: "Navigation data for a map is not available yet." },
  navmesh_incompatible: { status: 503, message: "Navigation data for a map does not match the router version." },
  router_unavailable: { status: 503, message: "The router is not reachable." },
  route_timeout: { status: 504, message: "Route planning took too long." },
  route_data_unavailable: { status: 503, message: "Route data is not loaded." },
  internal_error: { status: 500, message: "Internal error." },
};

type Json = Record<string, unknown>;

/**
 * Reads and parses one fixture file.
 *
 * @param name - File name inside the route fixtures folder.
 * @returns The parsed JSON value.
 * @throws When the file is missing or is not valid JSON.
 */
function load(name: string): Json {
  const text = readFileSync(new URL(name, FIXTURE_DIR), "utf8");
  return JSON.parse(text) as Json;
}

/**
 * Lists the fixture file names, sorted.
 *
 * @returns File names of the route fixtures folder.
 */
function fixtureNames(): string[] {
  return readdirSync(FIXTURE_DIR).sort();
}

/**
 * Classifies a fixture file by the naming rule.
 *
 * @param name - File name.
 * @returns `p1`, `i1`, `error` or `response`.
 */
function classify(name: string): "p1" | "i1" | "error" | "response" {
  if (name.startsWith("request-p1-")) {
    return "p1";
  }
  if (name.startsWith("request-i1-")) {
    return "i1";
  }
  if (name.startsWith("error-")) {
    return "error";
  }
  return "response";
}

/**
 * Checks an error body against the error table and the message table.
 *
 * @param name - File name, which carries the status and the code.
 * @param body - Parsed error body.
 * @returns The list of violations; empty when the body is valid.
 */
function checkError(name: string, body: Json): string[] {
  const problems: string[] = [];
  const match = /^error-(\d{3})-([a-z_]+)\.json$/.exec(name);
  if (match === null) {
    return [`${name}: name does not match error-<status>-<code>.json`];
  }
  const status = Number(match[1]);
  const code = match[2] ?? "";
  const row = ERROR_TABLE[code];
  if (row === undefined) {
    return [`${name}: unknown code ${code}`];
  }
  if (row.status !== status) {
    problems.push(`${name}: status ${status} is not ${row.status}`);
  }
  if (body.error !== code) {
    problems.push(`${name}: error is not ${code}`);
  }
  if (body.message !== row.message) {
    problems.push(`${name}: message differs from the message table`);
  }
  if (Object.keys(body).sort().join(",") !== "details,error,message,requestId,version") {
    problems.push(`${name}: keys are not exactly version, requestId, error, message, details`);
  }
  if (body.version !== 1) {
    problems.push(`${name}: version is not 1`);
  }
  if (!Array.isArray(body.details)) {
    problems.push(`${name}: details is not an array`);
  }
  return problems;
}

/**
 * Applies the 6.1 rule for a body that is not a JSON object.
 *
 * @param body - Any parsed JSON value.
 * @returns One `{ path: "", problem: "type" }` detail when the value is not an object; empty otherwise.
 */
function bodyShapeDetails(body: unknown): { path: string; problem: string }[] {
  const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
  return isObject ? [] : [{ path: "", problem: "type" }];
}

/**
 * Checks a P1 request body against the 6.1 rules.
 *
 * @param body - Parsed body.
 * @returns The problem list as `path:problem`; empty when valid.
 */
function checkP1(body: Json): string[] {
  const problems: string[] = [];
  if (body.version === undefined) {
    problems.push("version:required");
  } else if (typeof body.version !== "number") {
    problems.push("version:type");
  } else if (body.version !== 1) {
    problems.push("version:unsupported");
  }
  const stops = body.stops;
  if (stops === undefined) {
    problems.push("stops:required");
  } else if (!Array.isArray(stops)) {
    problems.push("stops:type");
  } else if (stops.length < 2 || stops.length > 8) {
    problems.push("stops:length");
  }
  if (Array.isArray(stops)) {
    stops.forEach((raw, index) => {
      const isStopObject = typeof raw === "object" && raw !== null && !Array.isArray(raw);
      if (!isStopObject) {
        problems.push(`stops.${index}:type`);
        return;
      }
      const stop = raw as Json;
      const mapId = stop.mapId;
      if (!Number.isInteger(mapId) || (mapId as number) < 0 || (mapId as number) > 2 ** 31 - 1) {
        problems.push(`stops.${index}.mapId:range`);
      }
      for (const axis of ["x", "y"]) {
        const value = stop[axis];
        if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 20000) {
          problems.push(`stops.${index}.${axis}:range`);
        }
      }
      const z = stop.z;
      if (z !== undefined && z !== null && (typeof z !== "number" || !Number.isFinite(z))) {
        problems.push(`stops.${index}.z:type`);
      }
    });
  }
  const profileId = body.profileId;
  if (profileId !== undefined && (!Number.isInteger(profileId) || (profileId as number) < 1)) {
    problems.push("profileId:range");
  }
  const overrides: unknown = body.overrides;
  const overridesIsObject = typeof overrides === "object" && overrides !== null && !Array.isArray(overrides);
  if (overrides !== undefined && !overridesIsObject) {
    problems.push("overrides:type");
  }
  const rawOptions: unknown = body.options;
  const optionsIsObject = typeof rawOptions === "object" && rawOptions !== null && !Array.isArray(rawOptions);
  if (rawOptions !== undefined && !optionsIsObject) {
    problems.push("options:type");
  } else if (rawOptions !== undefined) {
    const options = rawOptions as Json;
    const variants = options.variants as unknown[] | undefined;
    if (variants !== undefined) {
      if (!Array.isArray(variants) || variants.length === 0) {
        problems.push("options.variants:length");
      } else {
        variants.forEach((v, index) => {
          if (!VARIANT_ORDER.includes(v as string)) {
            problems.push(`options.variants.${index}:enum`);
          }
        });
      }
    }
    for (const flag of ["avoidSteep", "useHearthstone"]) {
      if (options[flag] !== undefined && typeof options[flag] !== "boolean") {
        problems.push(`options.${flag}:type`);
      }
    }
    const densify = options.densifyYd;
    if (densify !== undefined && (typeof densify !== "number" || !(densify === 0 || (densify >= 2 && densify <= 50)))) {
      problems.push("options.densifyYd:range");
    }
  }
  return problems;
}

/**
 * Checks an I1 request body: the 6.1 rules on the shared fields plus `requestId` and `profile`.
 *
 * @param body - Parsed body.
 * @returns The problem list; empty when valid.
 */
function checkI1(body: Json): string[] {
  const shared = { ...body };
  delete shared.requestId;
  delete shared.profile;
  delete shared.profileId;
  delete shared.overrides;
  const problems = checkP1(shared);
  for (const forbidden of ["profileId", "overrides"]) {
    if (body[forbidden] !== undefined) {
      problems.push(`${forbidden}:forbidden`);
    }
  }
  const requestId = body.requestId;
  if (requestId === undefined) {
    problems.push("requestId:required");
  } else if (typeof requestId !== "string") {
    problems.push("requestId:type");
  } else if (!/^[\x20-\x7e]{1,64}$/.test(requestId)) {
    problems.push("requestId:length");
  }
  const profile = body.profile as Json | undefined;
  if (profile === undefined) {
    problems.push("profile:required");
    return problems;
  }
  if (!["alliance", "horde"].includes(profile.faction as string)) {
    problems.push("profile.faction:enum");
  }
  const level = profile.level;
  if (!Number.isInteger(level) || (level as number) < 1 || (level as number) > 255) {
    problems.push("profile.level:range");
  }
  if (!["walk", "mount60", "mount100"].includes(profile.movementMode as string)) {
    problems.push("profile.movementMode:enum");
  }
  const bonus = profile.speedBonusPct;
  if (typeof bonus !== "number" || bonus < 0 || bonus > 100) {
    problems.push("profile.speedBonusPct:range");
  }
  const locked = profile.lockedTaxiNodeIds;
  if (!Array.isArray(locked) || locked.some((id) => !Number.isInteger(id) || (id as number) < 1)) {
    problems.push("profile.lockedTaxiNodeIds:range");
  }
  const hearthstone = profile.hearthstone as Json | undefined;
  if (hearthstone === undefined || typeof hearthstone.enabled !== "boolean") {
    problems.push("profile.hearthstone:type");
  } else {
    const npcId = hearthstone.npcId;
    if (npcId !== null && !Number.isInteger(npcId)) {
      problems.push("profile.hearthstone.npcId:type");
    }
    const bind = hearthstone.bind as Json | null | undefined;
    if (bind !== null) {
      const isObject = typeof bind === "object" && !Array.isArray(bind);
      if (!isObject) {
        problems.push("profile.hearthstone.bind:type");
      } else {
        if (!Number.isInteger(bind.mapId)) {
          problems.push("profile.hearthstone.bind.mapId:range");
        }
        for (const axis of ["x", "y"]) {
          const value = bind[axis];
          if (typeof value !== "number" || !Number.isFinite(value)) {
            problems.push(`profile.hearthstone.bind.${axis}:range`);
          }
        }
      }
    }
  }
  if (typeof profile.enemyHubWarnings !== "boolean") {
    problems.push("profile.enemyHubWarnings:type");
  }
  return problems;
}

/**
 * Flattened point count of a leg.
 *
 * @param leg - Parsed leg.
 * @returns Number of points over all pieces.
 */
function pointCount(leg: Json): number {
  const pieces = leg.polyline3d as { coords: number[] }[];
  return pieces.reduce((sum, piece) => sum + piece.coords.length / 3, 0);
}

/**
 * 3D length of the drawn line of a leg (sum over pieces).
 *
 * @param leg - Parsed leg.
 * @returns Length in yards.
 */
function drawnLength(leg: Json): number {
  let total = 0;
  for (const piece of leg.polyline3d as { coords: number[] }[]) {
    const c = piece.coords;
    for (let i = 0; i + 5 < c.length; i += 3) {
      const at = (offset: number): number => c[i + offset] ?? 0;
      total += Math.hypot(at(3) - at(0), at(4) - at(1), at(5) - at(2));
    }
  }
  return total;
}

/**
 * Checks one leg against the geometry, transport and warning rules.
 *
 * @param leg - Parsed leg.
 * @param label - Prefix for violation messages.
 * @returns The violations.
 */
function checkLeg(leg: Json, label: string): string[] {
  const problems: string[] = [];
  const mode = leg.mode as string;
  const geometry = leg.geometry as string;
  const from = leg.from as { mapId: number };
  const to = leg.to as { mapId: number };
  if (!LEG_MODES.includes(mode)) {
    problems.push(`${label}: mode ${mode} outside LegMode`);
  }
  if (!GEOMETRIES.includes(geometry)) {
    problems.push(`${label}: geometry ${geometry} outside LegGeometry`);
  }
  let expected: string;
  if (["walk", "swim", "steep", "flight", "elevator"].includes(mode)) {
    expected = "path";
  } else if (RIDE_MODES.includes(mode)) {
    expected = from.mapId === to.mapId ? "straight" : "points";
  } else {
    expected = "points";
  }
  if (geometry !== expected) {
    problems.push(`${label}: geometry ${geometry} should be ${expected} for ${mode}`);
  }
  const pieces = leg.polyline3d as { mapId: number; coords: number[] }[];
  for (const piece of pieces) {
    if (piece.coords.length === 0 || piece.coords.length % 3 !== 0) {
      problems.push(`${label}: coords length ${piece.coords.length} is not a positive multiple of 3`);
    }
  }
  if (mode === "elevator" && pointCount(leg) !== 2) {
    problems.push(`${label}: elevator leg needs exactly the two link corners`);
  }
  if (mode === "flight") {
    const firstMap = pieces[0]?.mapId;
    const lastMap = pieces[pieces.length - 1]?.mapId;
    if (firstMap !== from.mapId || lastMap !== to.mapId) {
      problems.push(`${label}: flight pieces do not start and end on the leg maps`);
    }
  }
  if (geometry === "points") {
    const onePoint = pieces.every((piece) => piece.coords.length === 3);
    const maps = from.mapId === to.mapId ? 1 : 2;
    if (!onePoint || pieces.length !== maps) {
      problems.push(`${label}: points leg needs one one-point piece per map`);
    }
    if (leg.distanceYd !== 0) {
      problems.push(`${label}: points leg distanceYd is not 0`);
    }
  } else if (Math.abs(drawnLength(leg) - (leg.distanceYd as number)) > 0.1) {
    problems.push(`${label}: distanceYd differs from the drawn line`);
  }
  const transport = leg.transport as { kind: string; routeKind?: string } | null;
  if (["walk", "swim", "steep"].includes(mode)) {
    if (transport !== null) {
      problems.push(`${label}: ${mode} leg has a transport`);
    }
  } else if (transport === null) {
    problems.push(`${label}: ${mode} leg has no transport`);
  } else {
    const wantKind = mode === "flight" || mode === "elevator" || mode === "hearthstone" ? mode : "route";
    if (transport.kind !== wantKind) {
      problems.push(`${label}: transport kind ${transport.kind} should be ${wantKind}`);
    }
    if (wantKind === "route" && transport.routeKind !== mode) {
      problems.push(`${label}: routeKind does not match the mode`);
    }
  }
  const count = pointCount(leg);
  for (const warning of leg.warnings as Json[]) {
    if (Object.keys(warning).sort().join(",") !== WARNING_KEYS.join(",")) {
      problems.push(`${label}: warning keys are not the eleven WarningDto keys`);
    }
    if (!WARNING_CODES.includes(warning.code as string)) {
      problems.push(`${label}: warning code ${String(warning.code)} outside WarningCode`);
    } else if (!LEG_WARNING_CODES.includes(warning.code as string)) {
      problems.push(`${label}: warning code ${String(warning.code)} outside leg codes`);
    }
    const fromIndex = warning.fromIndex as number | null;
    const toIndex = warning.toIndex as number | null;
    if (fromIndex !== null || toIndex !== null) {
      const inside =
        fromIndex !== null && toIndex !== null && fromIndex >= 0 && fromIndex <= toIndex && toIndex < count;
      if (!inside) {
        problems.push(`${label}: warning index range is outside the leg points`);
      }
    }
  }
  return problems;
}

/**
 * Checks a 200 response body against the response rules.
 *
 * @param body - Parsed body.
 * @returns The violations; empty when the body is valid.
 */
function checkResponse(body: Json): string[] {
  const problems: string[] = [];
  if (body.version !== 1) {
    problems.push("version is not 1");
  }
  const variants = body.variants as Json[];
  const unavailable = body.unavailable as { kind: string; code: string }[];
  const shownKinds = variants.map((v) => v.kind as string);
  const rank = (kind: string): number => VARIANT_ORDER.indexOf(kind);
  const ordered = shownKinds.every((kind, i) => i === 0 || rank(shownKinds[i - 1] ?? "") < rank(kind));
  if (!ordered) {
    problems.push("variants are not in fastest, safer, cheapest, groundOnly order");
  }
  for (const entry of unavailable) {
    if (shownKinds.includes(entry.kind)) {
      problems.push(`${entry.kind} is both shown and unavailable`);
    }
    if (!UNAVAILABLE_CODES.includes(entry.code)) {
      problems.push(`unavailable code ${entry.code} outside UnavailableCode`);
    }
  }
  const absent = unavailable.map((entry) => entry.kind);
  if (new Set([...shownKinds, ...absent]).size !== shownKinds.length + absent.length) {
    problems.push("a variant kind appears twice");
  }
  variants.forEach((variant, index) => {
    const label = String(variant.kind);
    const summary = variant.summary as Json;
    const legs = variant.legs as Json[];
    const sameAs = variant.sameAs as string | null;
    if (sameAs !== null) {
      const target = variants.slice(0, index).find((v) => v.kind === sameAs);
      if (target === undefined || target.sameAs !== null) {
        problems.push(`${label}: sameAs ${sameAs} is not an earlier shown variant`);
      } else if (JSON.stringify(summary) !== JSON.stringify(target.summary)) {
        problems.push(`${label}: summary differs from ${sameAs}`);
      }
      if (legs.length !== 0) {
        problems.push(`${label}: sameAs variant has legs`);
      }
      return;
    }
    const tolerance = 0.05 * legs.length;
    const sum = (key: string): number => legs.reduce((total, leg) => total + (leg[key] as number), 0);
    if (Math.abs(sum("durationSec") - (summary.durationSec as number)) > tolerance) {
      problems.push(`${label}: summary durationSec is not the sum of its legs`);
    }
    if (Math.abs(sum("distanceYd") - (summary.distanceYd as number)) > tolerance) {
      problems.push(`${label}: summary distanceYd is not the sum of its legs`);
    }
    if (sum("fareCopper") !== summary.fareCopper) {
      problems.push(`${label}: summary fareCopper is not the sum of its legs`);
    }
    if (legs.some((leg) => leg.isEstimated === true) !== summary.isEstimated) {
      problems.push(`${label}: summary isEstimated is not the OR of its legs`);
    }
    const codes: string[] = [];
    for (const leg of legs) {
      for (const warning of leg.warnings as { code: string }[]) {
        if (!codes.includes(warning.code)) {
          codes.push(warning.code);
        }
      }
    }
    if (JSON.stringify(codes) !== JSON.stringify(summary.warningCodes)) {
      problems.push(`${label}: warningCodes are not the distinct leg codes in first-seen order`);
    }
    legs.forEach((leg, legIndex) => {
      problems.push(...checkLeg(leg, `${label}.legs.${legIndex}`));
    });
  });
  for (const warning of body.warnings as Json[]) {
    if (Object.keys(warning).sort().join(",") !== WARNING_KEYS.join(",")) {
      problems.push("response warning keys are not the eleven WarningDto keys");
    }
    if (!WARNING_CODES.includes(warning.code as string)) {
      problems.push(`response warning code ${String(warning.code)} outside WarningCode`);
    } else if (!RESPONSE_WARNING_CODES.includes(warning.code as string)) {
      problems.push(`response warning code ${String(warning.code)} outside response codes`);
    }
    const needsMap = ["transport_data_missing", "tiles_missing"].includes(warning.code as string);
    if (needsMap && !Number.isInteger(warning.mapId)) {
      problems.push(`response warning ${String(warning.code)} has no mapId`);
    }
  }
  return problems;
}

/**
 * Loads a fixture and applies a mutation to a deep copy of it.
 *
 * @param name - File name inside the route fixtures folder.
 * @param mutate - Edits the copy in place.
 * @returns The mutated copy.
 * @throws When the file is missing or is not valid JSON.
 */
function mutated(name: string, mutate: (body: Json) => void): Json {
  const copy = JSON.parse(JSON.stringify(load(name))) as Json;
  mutate(copy);
  return copy;
}

/**
 * Finds the first leg of the first variant that has the given mode.
 *
 * @param body - Parsed 200 body.
 * @param mode - Leg mode to look for.
 * @returns The leg, to be edited in place.
 * @throws When no leg has the mode.
 */
function legOf(body: Json, mode: string): Json {
  const variants = body.variants as { legs: Json[] }[];
  const found = variants[0]?.legs.find((leg) => leg.mode === mode);
  if (found === undefined) {
    throw new Error(`fixture has no ${mode} leg`);
  }
  return found;
}

/**
 * Unwraps an indexed element that the fixture must hold.
 *
 * @param value - Element read by index.
 * @returns The element.
 * @throws When the element is missing.
 */
function need<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("fixture lacks an expected element");
  }
  return value;
}

/**
 * Asserts that a violation list holds a message with the given text.
 *
 * @param problems - Output of a checker.
 * @param fragment - Text the expected violation contains.
 */
function expectProblem(problems: string[], fragment: string): void {
  const hit = problems.some((problem) => problem.includes(fragment));
  expect(hit, `no violation contains "${fragment}" in ${JSON.stringify(problems)}`).toBe(true);
}

/**
 * Collects the 200 bodies of the folder.
 *
 * @returns Pairs of file name and parsed body.
 */
function responses(): [string, Json][] {
  return fixtureNames()
    .filter((name) => classify(name) === "response")
    .map((name) => [name, load(name)]);
}

describe("route fixtures: folder", () => {
  it("names every file by the naming rule and holds exactly the contract files", () => {
    expect(fixtureNames()).toEqual(
      [
        "request-p1-full.json",
        "request-p1-minimal.json",
        "request-i1-full.json",
        "bench-9-legs.json",
        "two-stops-walk-elevator.json",
        "danger-safer.json",
        "transports.json",
        "hearthstone-guessed-level.json",
        "hearthstone-bind-missing.json",
        "hearthstone-bind-unreachable.json",
        ...Object.entries(ERROR_TABLE).map(([code, row]) => `error-${row.status}-${code}.json`),
      ].sort(),
    );
  });
});

describe("route fixtures: error bodies", () => {
  const errorNames = fixtureNames().filter((name) => classify(name) === "error");

  it.each(errorNames)("%s matches the error and message tables", (name) => {
    expect(checkError(name, load(name))).toEqual([]);
  });

  it("uses a null requestId for unsupported_version and the three-detail shape for invalid_request", () => {
    expect(load("error-400-unsupported_version.json").requestId).toBeNull();
    const details = load("error-400-invalid_request.json").details as { path: string }[];
    expect(details).toHaveLength(3);
    expect(details.some((d) => d.path.startsWith("overrides."))).toBe(true);
  });

  it("holds a number and a null nearestYd in stop_unwalkable", () => {
    const details = load("error-422-stop_unwalkable.json").details as { nearestYd: number | null }[];
    expect(details.map((d) => typeof d.nearestYd)).toEqual(["number", "object"]);
    expect(details[1]?.nearestYd).toBeNull();
  });

  it("rejects a status that differs from the table", () => {
    const good = load("error-503-router_unavailable.json");
    expectProblem(checkError("error-500-router_unavailable.json", good), "status 500 is not 503");
  });

  it("rejects a message that differs from the table", () => {
    const bad = mutated("error-503-router_unavailable.json", (body) => {
      body.message = "Nope.";
    });
    expectProblem(checkError("error-503-router_unavailable.json", bad), "message differs from the message table");
  });

  it("rejects an extra key", () => {
    const bad = mutated("error-503-router_unavailable.json", (body) => {
      body.extra = 1;
    });
    expectProblem(checkError("error-503-router_unavailable.json", bad), "keys are not exactly");
  });

  it("rejects an unknown code", () => {
    const good = load("error-503-router_unavailable.json");
    expectProblem(checkError("error-503-made_up.json", good), "unknown code made_up");
  });
});

describe("route fixtures: 200 bodies", () => {
  it.each(responses().map(([name]) => name))("%s meets the response rules", (name) => {
    expect(checkResponse(load(name))).toEqual([]);
  });

  it("covers every mode, warning code, absence code, geometry and transport kind", () => {
    const modes = new Set<string>();
    const codes = new Set<string>();
    const absent = new Set<string>();
    const geometries = new Set<string>();
    const kinds = new Set<string>();
    for (const [, body] of responses()) {
      for (const entry of body.unavailable as { code: string }[]) {
        absent.add(entry.code);
      }
      for (const warning of body.warnings as { code: string }[]) {
        codes.add(warning.code);
      }
      for (const variant of body.variants as Json[]) {
        for (const leg of variant.legs as Json[]) {
          modes.add(leg.mode as string);
          geometries.add(leg.geometry as string);
          const transport = leg.transport as { kind: string } | null;
          if (transport !== null) {
            kinds.add(transport.kind);
          }
          for (const warning of leg.warnings as { code: string }[]) {
            codes.add(warning.code);
          }
        }
      }
    }
    expect([...modes].sort()).toEqual([...LEG_MODES].sort());
    expect([...codes].sort()).toEqual([...WARNING_CODES].sort());
    expect([...absent].sort()).toEqual([...UNAVAILABLE_CODES].sort());
    expect([...geometries].sort()).toEqual([...GEOMETRIES].sort());
    expect([...kinds].sort()).toEqual([...TRANSPORT_KINDS].sort());
  });

  it("holds sameAs, stub null, stub set and levelGuessed true across the folder", () => {
    const bodies = responses().map(([, body]) => body);
    const variants = bodies.flatMap((body) => body.variants as Json[]);
    const stops = bodies.flatMap((body) => body.stops as Json[]);
    expect(variants.some((v) => v.sameAs !== null)).toBe(true);
    expect(stops.some((s) => s.stub === null)).toBe(true);
    expect(stops.some((s) => s.stub !== null)).toBe(true);
    expect(stops.some((s) => s.levelGuessed === true)).toBe(true);
  });

  it("rejects an unknown mode", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      legOf(body, "walk").mode = "teleport";
    });
    expectProblem(checkResponse(bad), "mode teleport outside LegMode");
  });

  it("rejects a kind both shown and unavailable", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      (body.unavailable as unknown[]).push({ kind: "fastest", code: "not_requested" });
    });
    expectProblem(checkResponse(bad), "fastest is both shown and unavailable");
  });

  it("rejects a summary duration off by one second", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      const summary = (body.variants as { summary: { durationSec: number } }[])[0]?.summary;
      Object.assign(summary ?? {}, { durationSec: (summary?.durationSec ?? 0) + 1 });
    });
    expectProblem(checkResponse(bad), "summary durationSec is not the sum of its legs");
  });

  it("rejects a sameAs variant whose summary differs from its target", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      const summary = (body.variants as { summary: { durationSec: number } }[])[1]?.summary;
      Object.assign(summary ?? {}, { durationSec: (summary?.durationSec ?? 0) + 1 });
    });
    expectProblem(checkResponse(bad), "summary differs from fastest");
  });

  it("rejects a summary fare off by one copper", () => {
    const bad = mutated("transports.json", (body) => {
      const summary = (body.variants as { summary: { fareCopper: number } }[])[0]?.summary;
      Object.assign(summary ?? {}, { fareCopper: (summary?.fareCopper ?? 0) + 1 });
    });
    expectProblem(checkResponse(bad), "summary fareCopper is not the sum of its legs");
  });

  it("rejects a summary isEstimated that is not the OR of its legs", () => {
    const bad = mutated("transports.json", (body) => {
      const summary = (body.variants as { summary: { isEstimated: boolean } }[])[0]?.summary;
      Object.assign(summary ?? {}, { isEstimated: !(summary?.isEstimated ?? false) });
    });
    expectProblem(checkResponse(bad), "summary isEstimated is not the OR of its legs");
  });

  it("rejects warningCodes out of first-seen order", () => {
    const bad = mutated("transports.json", (body) => {
      const summary = (body.variants as { summary: { warningCodes: string[] } }[])[0]?.summary;
      summary?.warningCodes.reverse();
    });
    expectProblem(checkResponse(bad), "warningCodes are not the distinct leg codes in first-seen order");
  });

  it("rejects variants out of the fixed order", () => {
    const bad = mutated("danger-safer.json", (body) => {
      (body.variants as unknown[]).reverse();
    });
    expectProblem(checkResponse(bad), "variants are not in fastest, safer, cheapest, groundOnly order");
  });

  it("rejects a boat leg drawn as a path", () => {
    const bad = mutated("transports.json", (body) => {
      legOf(body, "boat").geometry = "path";
    });
    expectProblem(checkResponse(bad), "geometry path should be points for boat");
  });

  it("rejects a points leg with a distance", () => {
    const bad = mutated("transports.json", (body) => {
      legOf(body, "boat").distanceYd = 5;
    });
    expectProblem(checkResponse(bad), "points leg distanceYd is not 0");
  });

  it("rejects coords whose length is not a multiple of 3", () => {
    const bad = mutated("transports.json", (body) => {
      const pieces = legOf(body, "swim").polyline3d as { coords: number[] }[];
      pieces[0]?.coords.push(1);
    });
    expectProblem(checkResponse(bad), "is not a positive multiple of 3");
  });

  it("rejects a transport kind that does not fit the mode", () => {
    const bad = mutated("transports.json", (body) => {
      (legOf(body, "flight").transport as Json).kind = "route";
    });
    expectProblem(checkResponse(bad), "transport kind route should be flight");
  });

  it("rejects a route transport whose routeKind differs from the mode", () => {
    const bad = mutated("transports.json", (body) => {
      (legOf(body, "zeppelin").transport as Json).routeKind = "boat";
    });
    expectProblem(checkResponse(bad), "routeKind does not match the mode");
  });

  it("rejects a warning index past the leg points", () => {
    const bad = mutated("transports.json", (body) => {
      const warning = (legOf(body, "swim").warnings as Json[])[0];
      Object.assign(warning ?? {}, { fromIndex: 0, toIndex: 9999 });
    });
    expectProblem(checkResponse(bad), "warning index range is outside the leg points");
  });

  it("rejects a response with version 2", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      body.version = 2;
    });
    expectProblem(checkResponse(bad), "version is not 1");
  });

  it("rejects an unavailable code outside UnavailableCode", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      (body.unavailable as unknown[]).push({ kind: "groundOnly", code: "made_up" });
    });
    expectProblem(checkResponse(bad), "outside UnavailableCode");
  });

  it("rejects a kind listed twice in unavailable", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      (body.unavailable as unknown[]).push(
        { kind: "groundOnly", code: "not_requested" },
        { kind: "groundOnly", code: "not_requested" },
      );
    });
    expectProblem(checkResponse(bad), "appears twice");
  });

  it("rejects a sameAs that names a later variant", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      Object.assign(need((body.variants as Json[])[1]), { sameAs: "groundOnly" });
    });
    expectProblem(checkResponse(bad), "is not an earlier shown variant");
  });

  it("rejects a sameAs variant that carries legs", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      const variants = body.variants as { legs: Json[] }[];
      need(variants[1]).legs.push(structuredClone(need(need(variants[0]).legs[0])));
    });
    expectProblem(checkResponse(bad), "sameAs variant has legs");
  });

  it("rejects a summary distance off the legs", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      const summary = need((body.variants as { summary: { distanceYd: number } }[])[0]).summary;
      summary.distanceYd += 1;
    });
    expectProblem(checkResponse(bad), "summary distanceYd is not the sum of its legs");
  });

  it("rejects an unknown leg geometry", () => {
    const bad = mutated("transports.json", (body) => {
      legOf(body, "swim").geometry = "curve";
    });
    expectProblem(checkResponse(bad), "outside LegGeometry");
  });

  it("rejects a points leg with two points in one piece", () => {
    const bad = mutated("transports.json", (body) => {
      const pieces = legOf(body, "boat").polyline3d as { coords: number[] }[];
      need(pieces[0]).coords.push(0, 0, 0);
    });
    expectProblem(checkResponse(bad), "points leg needs one one-point piece per map");
  });

  it("rejects a swim distance off the drawn line", () => {
    const bad = mutated("transports.json", (body) => {
      legOf(body, "swim").distanceYd = (legOf(body, "swim").distanceYd as number) + 1;
    });
    expectProblem(checkResponse(bad), "differs from the drawn line");
  });

  it("rejects a walk-like leg with a transport and a ride leg without one", () => {
    const withTransport = mutated("two-stops-walk-elevator.json", (body) => {
      legOf(body, "walk").transport = { kind: "route", routeKind: "boat" };
    });
    expectProblem(checkResponse(withTransport), "walk leg has a transport");
    const without = mutated("transports.json", (body) => {
      legOf(body, "flight").transport = null;
    });
    expectProblem(checkResponse(without), "flight leg has no transport");
  });

  it("rejects a leg warning code outside WarningCode", () => {
    const bad = mutated("transports.json", (body) => {
      Object.assign(need((legOf(body, "swim").warnings as Json[])[0]), { code: "made_up" });
    });
    expectProblem(checkResponse(bad), "warning code made_up outside WarningCode");
  });

  it("rejects a response warning with missing keys or an unknown code", () => {
    const missingKey = mutated("hearthstone-bind-missing.json", (body) => {
      delete need((body.warnings as Json[])[0]).mapId;
    });
    expectProblem(checkResponse(missingKey), "response warning keys");
    const badCode = mutated("hearthstone-bind-missing.json", (body) => {
      Object.assign(need((body.warnings as Json[])[0]), { code: "made_up" });
    });
    expectProblem(checkResponse(badCode), "response warning code made_up outside WarningCode");
  });

  it("rejects a warning without the eleven keys", () => {
    const bad = mutated("transports.json", (body) => {
      delete (legOf(body, "swim").warnings as Json[])[0]?.gapRatio;
    });
    expectProblem(checkResponse(bad), "warning keys are not the eleven WarningDto keys");
  });

  it.each([
    ["transports.json", "flight", "points", "geometry points should be path for flight"],
    ["transports.json", "portal", "path", "geometry path should be points for portal"],
    ["transports.json", "zeppelin", "points", "geometry points should be straight for zeppelin"],
    ["transports.json", "crossing", "points", "geometry points should be straight for crossing"],
    ["two-stops-walk-elevator.json", "elevator", "points", "geometry points should be path for elevator"],
    ["hearthstone-guessed-level.json", "hearthstone", "path", "geometry path should be points for hearthstone"],
  ])("rejects %s with the %s leg drawn as %s", (file, mode, geometry, fragment) => {
    const bad = mutated(file, (body) => {
      legOf(body, mode).geometry = geometry;
    });
    expectProblem(checkResponse(bad), fragment);
  });

  it("rejects an elevator leg with three corners", () => {
    const bad = mutated("two-stops-walk-elevator.json", (body) => {
      const pieces = legOf(body, "elevator").polyline3d as { coords: number[] }[];
      need(pieces[0]).coords.push(0, 0, 0);
    });
    expectProblem(checkResponse(bad), "elevator leg needs exactly the two link corners");
  });

  it("rejects a flight whose first or last piece is on another map than the leg end", () => {
    const first = mutated("transports.json", (body) => {
      need((legOf(body, "flight").polyline3d as { mapId: number }[])[0]).mapId = 9002;
    });
    expectProblem(checkResponse(first), "flight pieces do not start and end on the leg maps");
    const last = mutated("transports.json", (body) => {
      const pieces = legOf(body, "flight").polyline3d as { mapId: number }[];
      need(pieces[pieces.length - 1]).mapId = 9002;
    });
    expectProblem(checkResponse(last), "flight pieces do not start and end on the leg maps");
  });

  it.each([
    ["two-stops-walk-elevator.json", "elevator", "flight", "transport kind flight should be elevator"],
    ["hearthstone-guessed-level.json", "hearthstone", "route", "transport kind route should be hearthstone"],
    ["transports.json", "boat", "elevator", "transport kind elevator should be route"],
  ])("rejects the %s %s leg with transport kind %s", (file, mode, kind, fragment) => {
    const bad = mutated(file, (body) => {
      (legOf(body, mode).transport as Json).kind = kind;
    });
    expectProblem(checkResponse(bad), fragment);
  });

  it.each(["boat", "elevator", "hearthstone"])("rejects a %s leg without a transport", (mode) => {
    const file =
      mode === "elevator"
        ? "two-stops-walk-elevator.json"
        : mode === "hearthstone"
          ? "hearthstone-guessed-level.json"
          : "transports.json";
    const bad = mutated(file, (body) => {
      legOf(body, mode).transport = null;
    });
    expectProblem(checkResponse(bad), `${mode} leg has no transport`);
  });

  it("rejects a leg-only warning code at response level", () => {
    const bad = mutated("hearthstone-bind-missing.json", (body) => {
      Object.assign(need((body.warnings as Json[])[0]), { code: "high_level_zone" });
    });
    expectProblem(checkResponse(bad), "high_level_zone outside response codes");
  });

  it("rejects a response-only warning code on a leg", () => {
    const bad = mutated("transports.json", (body) => {
      Object.assign(need((legOf(body, "swim").warnings as Json[])[0]), { code: "hearthstone_bind_missing" });
    });
    expectProblem(checkResponse(bad), "hearthstone_bind_missing outside leg codes");
    const missingData = mutated("transports.json", (body) => {
      Object.assign(need((legOf(body, "swim").warnings as Json[])[0]), { code: "transport_data_missing" });
    });
    expectProblem(checkResponse(missingData), "transport_data_missing outside leg codes");
  });

  it("rejects a response transport_data_missing or tiles_missing without a mapId", () => {
    for (const code of ["transport_data_missing", "tiles_missing"]) {
      const bad = mutated("hearthstone-guessed-level.json", (body) => {
        Object.assign(need((body.warnings as Json[]).find((w) => w.code === code)), { mapId: null });
      });
      expectProblem(checkResponse(bad), `response warning ${code} has no mapId`);
    }
  });

  it("holds only the synthetic maps 9001 and 9002 in contract fixtures and 0 and 1 in bench-9-legs.json", () => {
    const contractSeen = new Set<number>();
    const benchSeen = new Set<number>();
    const walk = (value: unknown, target: Set<number>): void => {
      if (Array.isArray(value)) {
        value.forEach((item) => {
          walk(item, target);
        });
      } else if (typeof value === "object" && value !== null) {
        for (const [key, inner] of Object.entries(value)) {
          if (key === "mapId" && typeof inner === "number") {
            target.add(inner);
          }
          walk(inner, target);
        }
      }
    };
    for (const name of fixtureNames()) {
      walk(load(name), name === "bench-9-legs.json" ? benchSeen : contractSeen);
    }
    expect([...contractSeen].sort((a, b) => a - b)).toEqual([9001, 9002]);
    expect([...benchSeen].sort((a, b) => a - b)).toEqual([0, 1]);
  });
});

describe("route fixtures: requests", () => {
  it.each(["request-p1-full.json", "request-p1-minimal.json"])("%s meets the 6.1 rules", (name) => {
    expect(checkP1(load(name))).toEqual([]);
  });

  it("request-i1-full.json meets the 6.2 rules", () => {
    expect(checkI1(load("request-i1-full.json"))).toEqual([]);
  });

  it("rejects a version other than 1", () => {
    expect(checkP1({ ...load("request-p1-full.json"), version: 2 })).toContain("version:unsupported");
  });

  it("rejects a stops list that is too short", () => {
    const p1 = load("request-p1-full.json");
    expect(checkP1({ ...p1, stops: [(p1.stops as Json[])[0]] })).toContain("stops:length");
  });

  it("rejects a stop with a mapId or coordinate out of range", () => {
    const badMap = mutated("request-p1-full.json", (body) => {
      Object.assign((body.stops as Json[])[0] ?? {}, { mapId: -1 });
    });
    expect(checkP1(badMap)).toContain("stops.0.mapId:range");
    const hugeMap = mutated("request-p1-full.json", (body) => {
      Object.assign((body.stops as Json[])[0] ?? {}, { mapId: 2 ** 31 });
    });
    expect(checkP1(hugeMap)).toContain("stops.0.mapId:range");
    const badX = mutated("request-p1-full.json", (body) => {
      Object.assign((body.stops as Json[])[1] ?? {}, { x: 25000 });
    });
    expect(checkP1(badX)).toContain("stops.1.x:range");
    const badY = mutated("request-p1-full.json", (body) => {
      Object.assign((body.stops as Json[])[1] ?? {}, { y: -25000 });
    });
    expect(checkP1(badY)).toContain("stops.1.y:range");
  });

  it("rejects a stop z that is not a number", () => {
    const bad = mutated("request-p1-full.json", (body) => {
      Object.assign((body.stops as Json[])[0] ?? {}, { z: "high" });
    });
    expect(checkP1(bad)).toContain("stops.0.z:type");
  });

  it("rejects a profileId below 1", () => {
    const bad = mutated("request-p1-full.json", (body) => {
      body.profileId = 0;
    });
    expect(checkP1(bad)).toContain("profileId:range");
  });

  it("rejects options with an unknown variant, an empty variant list or a non-boolean flag", () => {
    const p1 = load("request-p1-full.json");
    expect(checkP1({ ...p1, options: { variants: ["teleport"] } })).toContain("options.variants.0:enum");
    expect(checkP1({ ...p1, options: { variants: [] } })).toContain("options.variants:length");
    expect(checkP1({ ...p1, options: { avoidSteep: "yes" } })).toContain("options.avoidSteep:type");
    expect(checkP1({ ...p1, options: { useHearthstone: 1 } })).toContain("options.useHearthstone:type");
  });

  it("rejects a densifyYd outside 0 and 2 to 50", () => {
    expect(checkP1({ ...load("request-p1-full.json"), options: { densifyYd: 1 } })).toContain(
      "options.densifyYd:range",
    );
  });

  it("rejects options that is not an object", () => {
    const bad = mutated("request-p1-full.json", (body) => {
      body.options = "fast";
    });
    expect(checkP1(bad)).toContain("options:type");
  });

  it("rejects an I1 hearthstone bind with a non-finite coordinate or a bad mapId, or a bad npcId", () => {
    const badX = mutated("request-i1-full.json", (body) => {
      const hearthstone = (body.profile as { hearthstone: { bind: Json } }).hearthstone;
      hearthstone.bind.x = "abc";
    });
    expect(checkI1(badX)).toContain("profile.hearthstone.bind.x:range");
    const badMap = mutated("request-i1-full.json", (body) => {
      const hearthstone = (body.profile as { hearthstone: { bind: Json } }).hearthstone;
      hearthstone.bind.mapId = 1.5;
    });
    expect(checkI1(badMap)).toContain("profile.hearthstone.bind.mapId:range");
    const badNpc = mutated("request-i1-full.json", (body) => {
      (body.profile as { hearthstone: Json }).hearthstone.npcId = "innkeeper";
    });
    expect(checkI1(badNpc)).toContain("profile.hearthstone.npcId:type");
  });

  it("accepts an I1 hearthstone with a null bind and a null npcId", () => {
    const body = mutated("request-i1-full.json", (copy) => {
      Object.assign((copy.profile as { hearthstone: Json }).hearthstone, { npcId: null, bind: null });
    });
    expect(checkI1(body)).toEqual([]);
  });

  it("rejects an I1 requestId that is empty", () => {
    expect(checkI1({ ...load("request-i1-full.json"), requestId: "" })).toContain("requestId:length");
  });

  it("rejects an I1 body without a profile", () => {
    expect(checkI1({ ...load("request-i1-full.json"), profile: undefined })).toContain("profile:required");
  });

  it.each([
    ["faction", "orc", "profile.faction:enum"],
    ["level", 256, "profile.level:range"],
    ["movementMode", "fly", "profile.movementMode:enum"],
    ["speedBonusPct", 101, "profile.speedBonusPct:range"],
    ["lockedTaxiNodeIds", [0], "profile.lockedTaxiNodeIds:range"],
    ["hearthstone", { enabled: "yes" }, "profile.hearthstone:type"],
    ["enemyHubWarnings", "no", "profile.enemyHubWarnings:type"],
  ])("rejects an I1 profile whose %s is invalid", (field, value, code) => {
    const bad = mutated("request-i1-full.json", (body) => {
      Object.assign(body.profile as Json, { [field]: value });
    });
    expect(checkI1(bad)).toContain(code);
  });

  it("rejects a missing or mistyped version, requestId and stops with their own code", () => {
    const p1 = load("request-p1-full.json");
    const i1 = load("request-i1-full.json");
    expect(checkP1({ ...p1, version: undefined })).toContain("version:required");
    expect(checkP1({ ...p1, version: "1" })).toContain("version:type");
    expect(checkP1({ ...p1, stops: undefined })).toContain("stops:required");
    expect(checkP1({ ...p1, stops: "abc" })).toContain("stops:type");
    expect(checkI1({ ...i1, requestId: undefined })).toContain("requestId:required");
    expect(checkI1({ ...i1, requestId: 7 })).toContain("requestId:type");
    expect(checkI1({ ...i1, requestId: "x".repeat(65) })).toContain("requestId:length");
  });

  it("accepts and rejects at the edge of every range rule", () => {
    const p1 = load("request-p1-full.json");
    const stopsOf = (count: number): Json[] =>
      Array.from({ length: count }, () => ({ mapId: 9001, x: 1, y: 2, z: null }));
    expect(checkP1({ ...p1, stops: stopsOf(8) })).toEqual([]);
    expect(checkP1({ ...p1, stops: stopsOf(9) })).toContain("stops:length");
    expect(checkP1({ ...p1, stops: stopsOf(2) })).toEqual([]);
    for (const [densify, ok] of [
      [0, true],
      [2, true],
      [50, true],
      [51, false],
      [1, false],
      [1.9, false],
    ] as const) {
      const problems = checkP1({ ...p1, options: { densifyYd: densify } });
      expect(problems.includes("options.densifyYd:range"), `densifyYd ${densify}`).toBe(!ok);
    }
    const stopWith = (patch: Json): Json => ({
      ...p1,
      stops: [
        { mapId: 9001, x: 1, y: 2, z: null, ...patch },
        { mapId: 9001, x: 1, y: 2, z: null },
      ],
    });
    expect(checkP1(stopWith({ mapId: 2 ** 31 - 1 }))).toEqual([]);
    expect(checkP1(stopWith({ mapId: 0 }))).toEqual([]);
    expect(checkP1(stopWith({ x: 20000, y: -20000 }))).toEqual([]);
    expect(checkP1(stopWith({ x: 20001 }))).toContain("stops.0.x:range");
    expect(checkP1(stopWith({ y: -20001 }))).toContain("stops.0.y:range");
  });

  it("checks overrides as an object and keeps profileId and overrides out of I1", () => {
    const p1 = load("request-p1-full.json");
    const i1 = load("request-i1-full.json");
    expect(checkP1({ ...p1, overrides: "level" })).toContain("overrides:type");
    expect(checkP1({ ...p1, overrides: [1] })).toContain("overrides:type");
    expect(checkP1({ ...p1, overrides: { level: 12 } })).toEqual([]);
    expect(checkI1({ ...i1, profileId: 3 })).toContain("profileId:forbidden");
    expect(checkI1({ ...i1, overrides: {} })).toContain("overrides:forbidden");
  });

  it("reports a non-object stop without throwing and a non-object body as one empty-path detail", () => {
    const p1 = load("request-p1-full.json");
    const stops = p1.stops as Json[];
    expect(checkP1({ ...p1, stops: [null, stops[1]] })).toContain("stops.0:type");
    expect(checkP1({ ...p1, stops: [3, "a"] })).toEqual(["stops.0:type", "stops.1:type"]);
    expect(bodyShapeDetails([1])).toEqual([{ path: "", problem: "type" }]);
    expect(bodyShapeDetails(null)).toEqual([{ path: "", problem: "type" }]);
    expect(bodyShapeDetails("x")).toEqual([{ path: "", problem: "type" }]);
    expect(bodyShapeDetails(p1)).toEqual([]);
  });
});

describe("route fixtures: docs/route-api.md", () => {
  const doc = readFileSync(new URL("../../docs/route-api.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");

  it("holds the contract sections in the fixed order", () => {
    const headings = [...doc.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    expect(headings).toEqual([
      "Units",
      "Modes",
      "Public request",
      "Internal request",
      "Request types",
      "Response",
      "Errors",
      "The internal hop",
      "Health",
      "Versioning",
      "Fixtures",
    ]);
  });

  it.each(Object.entries(ERROR_TABLE))("lists the %s message verbatim", (_code, row) => {
    expect(doc).toContain(row.message);
  });

  it.each(Object.entries(ERROR_TABLE))("has an error table row for %s with its status", (code, row) => {
    expect(doc).toMatch(new RegExp(`^\\| ${row.status} \\| \`${code}\` \\|`, "m"));
  });

  it.each([
    ["M1", "`walk`", "walk", "ground ribbon"],
    ["M2", "`swim`", "swim", "ground ribbon draped on the displayed surface"],
    ["M3", "`steep`", "steep \\(dashed warning\\)", "ground ribbon"],
    ["M4", "`flight`", "flight", "air polyline"],
    ["M5", "`boat`", "boat", "ground ribbon \\(sea surface\\)"],
    ["M6", "`zeppelin`", "zeppelin", "air polyline"],
    ["M7", "`tram`", "tram", "ground ribbon with the x-ray pass underground"],
    ["M8", "`elevator`", "elevator", "vertical lift"],
    ["M9", "`portal`", "portal", "ring at both ends, no connecting line"],
    ["M10", "`crossing`", "custom crossing", "ground ribbon"],
    ["M11", "`hearthstone`", "hearthstone", "ring at both ends, no connecting line"],
    ["M12", "none", "snap stub \\(dashed, grey\\)", "dashed segment from the requested point to the snapped point"],
  ])("has the mode table row %s with its mode, style and geometry cells", (id, mode, style, geometry) => {
    expect(doc).toMatch(new RegExp(`^\\| ${id} \\| [^|]+ \\| ${mode} \\| ${style} \\| ${geometry} \\|$`, "m"));
  });

  it.each([
    ["Public request", ["| `overrides` |", "| `options.densifyYd` |", '`{ "path": "", "problem": "type" }`']],
    ["Internal request", ["`RouterRouteRequestV1`", '"requestId":', '"profile":', "interface RouterProfile {"]],
    ["Request types", ["interface StopInputDto {", "interface RouteOptionsDto {", "interface RouteRequestDto {"]],
    [
      "Response",
      [
        "interface WarningDto {",
        "interface LegDto {",
        "interface RouteSummaryDto {",
        "interface RouteVariantDto {",
        "interface RouteStopDto {",
        "interface RouteHearthstoneDto {",
        "interface RouteResponseDto {",
        '"variants": [',
        "**Response warnings:**",
      ],
    ],
    ["Health", ["`RouterHealthV1`", '"tileBudgetBytes"', '"terminalsUnusable"', '"routeData": {']],
  ])("holds the body content of the %s section", (heading, fragments) => {
    const start = doc.indexOf(`## ${heading}\n`);
    expect(start, `section ${heading} exists`).toBeGreaterThanOrEqual(0);
    const next = doc.indexOf("\n## ", start + 1);
    const body = doc.slice(start, next === -1 ? undefined : next);
    for (const fragment of fragments) {
      expect(body, `${heading} holds ${fragment}`).toContain(fragment);
    }
  });

  it.each([
    ["invalid_request", "`[{ path, problem }]`, every problem"],
    ["stop_unwalkable", "`[{ stopIndex, nearestYd }]`"],
    ["unreachable", "`[{ segment, closestApproach, gapYd }]`"],
    ["map_not_baked", "`[{ stopIndex, mapId }]`"],
    ["navmesh_unavailable", "`[{ mapId }]`"],
    ["navmesh_incompatible", "`[{ mapId }]`"],
    ["router_unavailable", "`[]`"],
  ])("gives the %s error row its details cell", (code, details) => {
    const status = need(ERROR_TABLE[code]).status;
    const row = doc.split("\n").find((line) => line.startsWith(`| ${status} | \`${code}\` |`));
    expect(row, `row for ${code}`).toBeDefined();
    expect(row).toContain(`| ${details}`);
  });

  it("holds only the synthetic maps 9001 and 9002 in the doc", () => {
    const ids = [...doc.matchAll(/"?mapId"?:\s*(\d+)/g)].map((match) => Number(match[1]));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect([9001, 9002]).toContain(id);
    }
  });

  it.each(fixtureNames().filter((name) => name !== "bench-9-legs.json"))(
    "names the fixture file %s in the Fixtures section",
    (name) => {
      const fixtures = doc.slice(doc.indexOf("## Fixtures"));
      const isErrorFile = classify(name) === "error";
      const covered = isErrorFile
        ? fixtures.includes("`error-<status>-<code>.json`")
        : fixtures.includes(`\`${name}\``);
      expect(covered).toBe(true);
    },
  );
});
