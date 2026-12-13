import type { Faction } from "./route-data.types.js";

/** Profile as the router consumes it (inside `POST /v1/route`). */
export interface RouterProfile {
  faction: Faction;
  level: number;
  movementMode: "walk" | "mount60" | "mount100";
  speedBonusPct: number;
  lockedTaxiNodeIds: number[];
  hearthstone: { enabled: boolean; npcId: number | null; bind: { mapId: number; x: number; y: number } | null };
  enemyHubWarnings: boolean;
}
