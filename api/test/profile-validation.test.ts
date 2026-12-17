import { describe, expect, it } from "vitest";
import { validateProfileInput } from "../src/services/profile-validation.js";

const VALID = { name: "Example Hero", faction: "horde", level: 60, movementMode: "walk" };

/**
 * Validate and return the details, failing when the body was accepted.
 *
 * @param body - Body to validate.
 * @returns The problems.
 * @throws Error when the body was accepted.
 */
function detailsOf(body: unknown) {
  const result = validateProfileInput(body);
  if ("value" in result) {
    throw new Error("expected a rejection");
  }
  return result.details;
}

/**
 * Validate and return the value, failing when the body was rejected.
 *
 * @param body - Body to validate.
 * @returns The normalized profile.
 * @throws Error when the body was rejected.
 */
function valueOf(body: unknown) {
  const result = validateProfileInput(body);
  if ("details" in result) {
    throw new Error(`unexpected rejection ${JSON.stringify(result.details)}`);
  }
  return result.value;
}

describe("validateProfileInput", () => {
  it("applies every default to a minimal body and trims the name", () => {
    const value = valueOf({ ...VALID, name: "  Example Hero  " });

    expect(value).toEqual({
      name: "Example Hero",
      faction: "horde",
      level: 60,
      movementMode: "walk",
      speedBonusPct: 0,
      lockedTaxiNodeIds: [],
      hearthstone: { enabled: false, npcId: null },
      enemyHubWarnings: true,
      isDefault: false,
    });
  });

  it("ignores unknown and read-only keys", () => {
    const value = valueOf({ ...VALID, id: 7, createdAt: "x", updatedAt: "y", extra: 1 });

    expect(value).not.toHaveProperty("id");
    expect(value).not.toHaveProperty("createdAt");
    expect(value).not.toHaveProperty("updatedAt");
    expect(value).not.toHaveProperty("extra");
  });

  it.each([null, [], "text", 5, true])("rejects a non-object body %j with one type detail", (body) => {
    expect(detailsOf(body)).toEqual([{ path: "", problem: "type" }]);
  });

  it.each([
    ["", "length"],
    ["   ", "length"],
    ["a", null],
    ["a".repeat(40), null],
    ["a".repeat(41), "length"],
    ["  " + "a".repeat(40) + "  ", null],
    [5, "type"],
  ])("name %j gives %s", (name, problem) => {
    if (problem === null) {
      expect(valueOf({ ...VALID, name }).name).toBe(name.trim());
    } else {
      expect(detailsOf({ ...VALID, name })).toEqual([{ path: "name", problem }]);
    }
  });

  it.each([
    [0, "range"],
    [1, null],
    [255, null],
    [256, "range"],
    [1.5, "type"],
    ["60", "type"],
  ])("level %j gives %s", (level, problem) => {
    if (problem === null) {
      expect(valueOf({ ...VALID, level }).level).toBe(level);
    } else {
      expect(detailsOf({ ...VALID, level })).toEqual([{ path: "level", problem }]);
    }
  });

  it.each([
    [-1, "range"],
    [0, null],
    [100, null],
    [101, "range"],
    [2.5, "type"],
    [null, "type"],
  ])("speedBonusPct %j gives %s", (speedBonusPct, problem) => {
    const result = validateProfileInput({ ...VALID, speedBonusPct });
    if (problem === null) {
      expect("value" in result).toBe(true);
    } else {
      expect(detailsOf({ ...VALID, speedBonusPct })).toEqual([{ path: "speedBonusPct", problem }]);
    }
  });

  it("reports a missing required key, a wrong type and an unknown enum member", () => {
    expect(detailsOf({})).toEqual([
      { path: "name", problem: "required" },
      { path: "faction", problem: "required" },
      { path: "level", problem: "required" },
      { path: "movementMode", problem: "required" },
    ]);
    expect(detailsOf({ ...VALID, faction: 3 })).toEqual([{ path: "faction", problem: "type" }]);
    expect(detailsOf({ ...VALID, faction: "neutral" })).toEqual([{ path: "faction", problem: "enum" }]);
    expect(detailsOf({ ...VALID, movementMode: "fly" })).toEqual([{ path: "movementMode", problem: "enum" }]);
  });

  it("accepts 500 locked ids and rejects 501 with a length problem", () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

    expect(valueOf({ ...VALID, lockedTaxiNodeIds: ids(500) }).lockedTaxiNodeIds).toHaveLength(500);
    expect(detailsOf({ ...VALID, lockedTaxiNodeIds: ids(501) })).toEqual([
      { path: "lockedTaxiNodeIds", problem: "length" },
    ]);
  });

  it("flags a duplicate locked id at the later index and bad entries at their own index", () => {
    expect(detailsOf({ ...VALID, lockedTaxiNodeIds: [4, 5, 4] })).toEqual([
      { path: "lockedTaxiNodeIds.2", problem: "range" },
    ]);
    expect(detailsOf({ ...VALID, lockedTaxiNodeIds: [1, 0, 1.5, "x", 2147483648] })).toEqual([
      { path: "lockedTaxiNodeIds.1", problem: "range" },
      { path: "lockedTaxiNodeIds.2", problem: "type" },
      { path: "lockedTaxiNodeIds.3", problem: "type" },
      { path: "lockedTaxiNodeIds.4", problem: "range" },
    ]);
    expect(detailsOf({ ...VALID, lockedTaxiNodeIds: "1" })).toEqual([{ path: "lockedTaxiNodeIds", problem: "type" }]);
  });

  it("checks the hearthstone setting", () => {
    expect(valueOf({ ...VALID, hearthstone: { enabled: true, npcId: 12 } }).hearthstone).toEqual({
      enabled: true,
      npcId: 12,
    });
    expect(valueOf({ ...VALID, hearthstone: { enabled: false } }).hearthstone).toEqual({
      enabled: false,
      npcId: null,
    });
    expect(detailsOf({ ...VALID, hearthstone: { enabled: true } })).toEqual([
      { path: "hearthstone.npcId", problem: "hearthstone_npc_required" },
    ]);
    expect(detailsOf({ ...VALID, hearthstone: { enabled: true, npcId: null } })).toEqual([
      { path: "hearthstone.npcId", problem: "hearthstone_npc_required" },
    ]);
    expect(detailsOf({ ...VALID, hearthstone: { npcId: 3 } })).toEqual([
      { path: "hearthstone.enabled", problem: "required" },
    ]);
    expect(detailsOf({ ...VALID, hearthstone: { enabled: "yes", npcId: 0 } })).toEqual([
      { path: "hearthstone.enabled", problem: "type" },
      { path: "hearthstone.npcId", problem: "range" },
    ]);
    expect(detailsOf({ ...VALID, hearthstone: 1 })).toEqual([{ path: "hearthstone", problem: "type" }]);
  });

  it("checks the boolean flags", () => {
    expect(detailsOf({ ...VALID, enemyHubWarnings: "no", isDefault: 1 })).toEqual([
      { path: "enemyHubWarnings", problem: "type" },
      { path: "isDefault", problem: "type" },
    ]);
  });

  it("reports five faults at once", () => {
    const details = detailsOf({
      name: "",
      faction: "elf",
      level: 0,
      movementMode: 4,
      speedBonusPct: 101,
    });

    expect(details).toEqual([
      { path: "name", problem: "length" },
      { path: "faction", problem: "enum" },
      { path: "level", problem: "range" },
      { path: "movementMode", problem: "type" },
      { path: "speedBonusPct", problem: "range" },
    ]);
  });

  it("never throws and always returns a value or a detail for generated JSON values", () => {
    let seed = 20_240_601;
    const next = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const scalar = (): unknown =>
      pick<unknown>([null, true, false, 0, 1, -1, 1.5, 255, 256, 1e21, "", "x", "a".repeat(50), "horde", "walk"]);
    const value = (depth: number): unknown => {
      const roll = next();
      if (depth > 2 || roll < 0.5) {
        return scalar();
      }
      if (roll < 0.75) {
        return Array.from({ length: Math.floor(next() * 4) }, () => value(depth + 1));
      }
      const keys = [
        "name",
        "faction",
        "level",
        "movementMode",
        "speedBonusPct",
        "lockedTaxiNodeIds",
        "hearthstone",
        "enabled",
        "npcId",
        "enemyHubWarnings",
        "isDefault",
        "__proto__",
        "constructor",
      ];
      const record: Record<string, unknown> = {};
      for (let index = 0; index < 4; index += 1) {
        Object.defineProperty(record, pick(keys), { value: value(depth + 1), enumerable: true, configurable: true });
      }
      return record;
    };

    for (let iteration = 0; iteration < 2000; iteration += 1) {
      const body = value(0);
      const result = validateProfileInput(body);
      if ("details" in result) {
        expect(result.details.length).toBeGreaterThan(0);
        continue;
      }
      const accepted = result.value;
      expect(accepted.name.length).toBeGreaterThanOrEqual(1);
      expect(accepted.name.length).toBeLessThanOrEqual(40);
      expect(["alliance", "horde"]).toContain(accepted.faction);
      expect(Number.isInteger(accepted.level)).toBe(true);
      expect(accepted.level).toBeGreaterThanOrEqual(1);
      expect(accepted.level).toBeLessThanOrEqual(255);
      expect(accepted.speedBonusPct).toBeGreaterThanOrEqual(0);
      expect(accepted.speedBonusPct).toBeLessThanOrEqual(100);
      expect(accepted.lockedTaxiNodeIds.length).toBeLessThanOrEqual(500);
      expect(new Set(accepted.lockedTaxiNodeIds).size).toBe(accepted.lockedTaxiNodeIds.length);
      expect(typeof accepted.hearthstone.enabled).toBe("boolean");
      expect(typeof accepted.enemyHubWarnings).toBe("boolean");
      expect(typeof accepted.isDefault).toBe("boolean");
    }
  });

  it.each(["walk", "mount60", "mount100"])("stores speedBonusPct as given in movement mode %s", (movementMode) => {
    const value = valueOf({ ...VALID, movementMode, speedBonusPct: 40 });

    expect(value.speedBonusPct).toBe(40);
  });
});
