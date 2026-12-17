import type { ErrorDetail } from "../http/error-body.js";
import type { Faction } from "./route-data.types.js";

/** Profile movement mode. Twin of `MovementMode` in `packages/api-client/src/dto.ts`. */
export type MovementMode = "walk" | "mount60" | "mount100";

/** Hearthstone setting of a profile. */
export interface HearthstoneSetting {
  enabled: boolean;
  npcId: number | null;
}

/** A profile input with every default applied and `name` trimmed. */
export interface NormalizedProfile {
  name: string;
  faction: Faction;
  level: number;
  movementMode: MovementMode;
  speedBonusPct: number;
  lockedTaxiNodeIds: number[];
  hearthstone: HearthstoneSetting;
  enemyHubWarnings: boolean;
  isDefault: boolean;
}

/** The result of {@link validateProfileInput}. */
export type ProfileValidation = { value: NormalizedProfile } | { details: ErrorDetail[] };

/** Largest value of a Postgres `integer` column. */
const INT_MAX = 2_147_483_647;
const NAME_MAX_LENGTH = 40;
const LEVEL_MAX = 255;
const SPEED_BONUS_MAX = 100;
const LOCKED_IDS_MAX = 500;
const FACTIONS: readonly Faction[] = ["alliance", "horde"];
const MOVEMENT_MODES: readonly MovementMode[] = ["walk", "mount60", "mount100"];

/**
 * Tell whether a value is a plain JSON object (not null, not an array).
 *
 * @param value - Any value.
 * @returns `true` for a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read an own property, so inherited keys never count as given.
 *
 * @param record - The object to read.
 * @param key - Property name.
 * @returns The value, or undefined when the object has no own property of that name.
 */
function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Check that a value is an integer inside `[min, max]`, recording the problem when it is not.
 *
 * @param value - The value to check.
 * @param path - JSON path for the problem.
 * @param min - Smallest allowed value.
 * @param max - Largest allowed value.
 * @param details - Collector of problems.
 * @returns The integer, or undefined after a `type` or `range` problem was recorded.
 */
function checkInteger(value: unknown, path: string, min: number, max: number, details: ErrorDetail[]) {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    details.push({ path, problem: "type" });
    return undefined;
  }
  if (value < min || value > max) {
    details.push({ path, problem: "range" });
    return undefined;
  }
  return value;
}

/**
 * Check a required integer field.
 *
 * @param value - The raw value; undefined means missing.
 * @param path - JSON path for problems.
 * @param min - Smallest allowed value.
 * @param max - Largest allowed value.
 * @param details - Collector of problems.
 * @param fallback - Value returned after a problem; the caller discards it.
 * @returns The integer or the fallback.
 */
function requiredInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
  details: ErrorDetail[],
  fallback: number,
) {
  if (value === undefined) {
    details.push({ path, problem: "required" });
    return fallback;
  }
  return checkInteger(value, path, min, max, details) ?? fallback;
}

/**
 * Check a required string-enum field.
 *
 * @param value - The raw value; undefined means missing.
 * @param allowed - The allowed strings.
 * @param path - JSON path for problems.
 * @param details - Collector of problems.
 * @param fallback - Value returned after a problem; the caller discards it.
 * @returns The enum member or the fallback.
 */
function requiredEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  details: ErrorDetail[],
  fallback: T,
): T {
  if (value === undefined) {
    details.push({ path, problem: "required" });
    return fallback;
  }
  if (typeof value !== "string") {
    details.push({ path, problem: "type" });
    return fallback;
  }
  const member = allowed.find((candidate) => candidate === value);
  if (member === undefined) {
    details.push({ path, problem: "enum" });
    return fallback;
  }
  return member;
}

/**
 * Check an optional boolean field.
 *
 * @param value - The raw value; undefined means the default.
 * @param path - JSON path for problems.
 * @param details - Collector of problems.
 * @param defaultValue - Value for a missing field, also returned after a problem.
 * @returns The boolean.
 */
function optionalBoolean(value: unknown, path: string, details: ErrorDetail[], defaultValue: boolean): boolean {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== "boolean") {
    details.push({ path, problem: "type" });
    return defaultValue;
  }
  return value;
}

/**
 * Check the `name` field: a string of 1 to 40 characters after trimming.
 *
 * @param value - The raw value.
 * @param details - Collector of problems.
 * @returns The trimmed name, or "" after a problem.
 */
function checkName(value: unknown, details: ErrorDetail[]): string {
  if (value === undefined) {
    details.push({ path: "name", problem: "required" });
    return "";
  }
  if (typeof value !== "string") {
    details.push({ path: "name", problem: "type" });
    return "";
  }
  const trimmed = value.trim();
  const characters = Array.from(trimmed).length;
  if (characters < 1 || characters > NAME_MAX_LENGTH) {
    details.push({ path: "name", problem: "length" });
    return "";
  }
  return trimmed;
}

/**
 * Check the optional `lockedTaxiNodeIds` list: at most 500 unique positive integers.
 *
 * @param value - The raw value; undefined means an empty list.
 * @param details - Collector of problems.
 * @returns The valid ids in order; a duplicate is dropped after a `range` problem at its later index.
 */
function checkLockedIds(value: unknown, details: ErrorDetail[]): number[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    details.push({ path: "lockedTaxiNodeIds", problem: "type" });
    return [];
  }
  if (value.length > LOCKED_IDS_MAX) {
    details.push({ path: "lockedTaxiNodeIds", problem: "length" });
    return [];
  }
  const seen = new Set<number>();
  const ids: number[] = [];
  value.forEach((item: unknown, index) => {
    const path = `lockedTaxiNodeIds.${String(index)}`;
    const id = checkInteger(item, path, 1, INT_MAX, details);
    if (id === undefined) {
      return;
    }
    if (seen.has(id)) {
      details.push({ path, problem: "range" });
      return;
    }
    seen.add(id);
    ids.push(id);
  });
  return ids;
}

/**
 * Check the optional `hearthstone` setting.
 *
 * @param value - The raw value; undefined means disabled without an NPC.
 * @param details - Collector of problems.
 * @returns The setting.
 */
function checkHearthstone(value: unknown, details: ErrorDetail[]): HearthstoneSetting {
  if (value === undefined) {
    return { enabled: false, npcId: null };
  }
  if (!isRecord(value)) {
    details.push({ path: "hearthstone", problem: "type" });
    return { enabled: false, npcId: null };
  }
  const rawEnabled = field(value, "enabled");
  let enabled = false;
  if (rawEnabled === undefined) {
    details.push({ path: "hearthstone.enabled", problem: "required" });
  } else if (typeof rawEnabled === "boolean") {
    enabled = rawEnabled;
  } else {
    details.push({ path: "hearthstone.enabled", problem: "type" });
  }

  const rawNpcId = field(value, "npcId");
  let npcId: number | null = null;
  let npcIdIsValid = true;
  if (rawNpcId !== undefined && rawNpcId !== null) {
    const checked = checkInteger(rawNpcId, "hearthstone.npcId", 1, INT_MAX, details);
    npcIdIsValid = checked !== undefined;
    npcId = checked ?? null;
  }
  if (enabled && npcId === null && npcIdIsValid) {
    details.push({ path: "hearthstone.npcId", problem: "hearthstone_npc_required" });
  }
  return { enabled, npcId };
}

/**
 * Validate a profile body: shape, types and ranges, collecting every problem. Pure: no referential checks.
 * Unknown keys and read-only keys are ignored.
 *
 * @param body - The parsed JSON body, of any type.
 * @returns The normalized profile, or every problem found. Never throws.
 */
export function validateProfileInput(body: unknown): ProfileValidation {
  if (!isRecord(body)) {
    return { details: [{ path: "", problem: "type" }] };
  }
  const details: ErrorDetail[] = [];
  const value: NormalizedProfile = {
    name: checkName(field(body, "name"), details),
    faction: requiredEnum(field(body, "faction"), FACTIONS, "faction", details, "alliance"),
    level: requiredInteger(field(body, "level"), "level", 1, LEVEL_MAX, details, 1),
    movementMode: requiredEnum(field(body, "movementMode"), MOVEMENT_MODES, "movementMode", details, "walk"),
    speedBonusPct: 0,
    lockedTaxiNodeIds: checkLockedIds(field(body, "lockedTaxiNodeIds"), details),
    hearthstone: checkHearthstone(field(body, "hearthstone"), details),
    enemyHubWarnings: optionalBoolean(field(body, "enemyHubWarnings"), "enemyHubWarnings", details, true),
    isDefault: optionalBoolean(field(body, "isDefault"), "isDefault", details, false),
  };
  const rawBonus = field(body, "speedBonusPct");
  if (rawBonus !== undefined) {
    value.speedBonusPct = checkInteger(rawBonus, "speedBonusPct", 0, SPEED_BONUS_MAX, details) ?? 0;
  }
  if (details.length > 0) {
    return { details };
  }
  return { value };
}
