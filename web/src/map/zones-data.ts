import { cellToLngLat } from "./world-geometry";
import type { ZoneFaction, ZoneInfo } from "./zones-layer";

/** Minimal map offset record required to project zone coordinates. */
export interface ZoneMapOffset {
  readonly id: number;
  readonly worldX: number;
  readonly worldY: number;
}

interface RawZoneSeed {
  readonly id: number;
  readonly mapId: number;
  readonly name: string;
  readonly minLevel: number;
  readonly maxLevel: number;
  readonly faction: ZoneFaction;
  readonly adtX: number;
  readonly adtY: number;
}

const ZONE_SEEDS: readonly RawZoneSeed[] = [
  // Eastern Kingdoms (mapId: 0)
  { id: 12, mapId: 0, name: "Elwynn Forest", minLevel: 1, maxLevel: 10, faction: "alliance", adtX: 32, adtY: 49 },
  { id: 1, mapId: 0, name: "Dun Morogh", minLevel: 1, maxLevel: 10, faction: "alliance", adtX: 33, adtY: 40 },
  { id: 85, mapId: 0, name: "Tirisfal Glades", minLevel: 1, maxLevel: 10, faction: "horde", adtX: 29, adtY: 26 },
  { id: 40, mapId: 0, name: "Westfall", minLevel: 10, maxLevel: 20, faction: "alliance", adtX: 29, adtY: 51 },
  { id: 38, mapId: 0, name: "Loch Modan", minLevel: 10, maxLevel: 20, faction: "alliance", adtX: 37, adtY: 40 },
  { id: 130, mapId: 0, name: "Silverpine Forest", minLevel: 10, maxLevel: 20, faction: "horde", adtX: 28, adtY: 30 },
  { id: 44, mapId: 0, name: "Redridge Mountains", minLevel: 15, maxLevel: 25, faction: "contested", adtX: 35, adtY: 49 },
  { id: 10, mapId: 0, name: "Duskwood", minLevel: 18, maxLevel: 30, faction: "contested", adtX: 32, adtY: 52 },
  { id: 267, mapId: 0, name: "Hillsbrad Foothills", minLevel: 20, maxLevel: 30, faction: "contested", adtX: 32, adtY: 32 },
  { id: 11, mapId: 0, name: "Wetlands", minLevel: 20, maxLevel: 30, faction: "contested", adtX: 36, adtY: 37 },
  { id: 45, mapId: 0, name: "Arathi Highlands", minLevel: 30, maxLevel: 40, faction: "contested", adtX: 36, adtY: 33 },
  { id: 33, mapId: 0, name: "Stranglethorn Vale", minLevel: 30, maxLevel: 45, faction: "contested", adtX: 31, adtY: 56 },
  { id: 3, mapId: 0, name: "Badlands", minLevel: 35, maxLevel: 45, faction: "contested", adtX: 37, adtY: 43 },
  { id: 8, mapId: 0, name: "Swamp of Sorrows", minLevel: 35, maxLevel: 45, faction: "contested", adtX: 37, adtY: 51 },
  { id: 47, mapId: 0, name: "The Hinterlands", minLevel: 40, maxLevel: 50, faction: "contested", adtX: 37, adtY: 30 },
  { id: 51, mapId: 0, name: "Searing Gorge", minLevel: 43, maxLevel: 50, faction: "contested", adtX: 34, adtY: 44 },
  { id: 4, mapId: 0, name: "Blasted Lands", minLevel: 45, maxLevel: 55, faction: "contested", adtX: 36, adtY: 54 },
  { id: 46, mapId: 0, name: "Burning Steppes", minLevel: 50, maxLevel: 58, faction: "contested", adtX: 34, adtY: 46 },
  { id: 28, mapId: 0, name: "Western Plaguelands", minLevel: 51, maxLevel: 58, faction: "contested", adtX: 33, adtY: 27 },
  { id: 139, mapId: 0, name: "Eastern Plaguelands", minLevel: 53, maxLevel: 60, faction: "contested", adtX: 38, adtY: 27 },
  // Kalimdor (mapId: 1)
  { id: 14, mapId: 1, name: "Durotar", minLevel: 1, maxLevel: 10, faction: "horde", adtX: 40, adtY: 32 },
  { id: 215, mapId: 1, name: "Mulgore", minLevel: 1, maxLevel: 10, faction: "horde", adtX: 32, adtY: 35 },
  { id: 141, mapId: 1, name: "Teldrassil", minLevel: 1, maxLevel: 10, faction: "alliance", adtX: 30, adtY: 14 },
  { id: 148, mapId: 1, name: "Darkshore", minLevel: 10, maxLevel: 20, faction: "alliance", adtX: 31, adtY: 21 },
  { id: 17, mapId: 1, name: "The Barrens", minLevel: 10, maxLevel: 25, faction: "horde", adtX: 36, adtY: 35 },
  { id: 406, mapId: 1, name: "Stonetalon Mountains", minLevel: 15, maxLevel: 27, faction: "contested", adtX: 31, adtY: 29 },
  { id: 331, mapId: 1, name: "Ashenvale", minLevel: 18, maxLevel: 30, faction: "contested", adtX: 34, adtY: 26 },
  { id: 400, mapId: 1, name: "Thousand Needles", minLevel: 25, maxLevel: 35, faction: "contested", adtX: 36, adtY: 42 },
  { id: 405, mapId: 1, name: "Desolace", minLevel: 30, maxLevel: 40, faction: "contested", adtX: 28, adtY: 35 },
  { id: 15, mapId: 1, name: "Dustwallow Marsh", minLevel: 35, maxLevel: 45, faction: "contested", adtX: 39, adtY: 38 },
  { id: 357, mapId: 1, name: "Feralas", minLevel: 40, maxLevel: 50, faction: "contested", adtX: 29, adtY: 41 },
  { id: 440, mapId: 1, name: "Tanaris", minLevel: 40, maxLevel: 50, faction: "contested", adtX: 38, adtY: 46 },
  { id: 16, mapId: 1, name: "Azshara", minLevel: 45, maxLevel: 55, faction: "contested", adtX: 41, adtY: 26 },
  { id: 361, mapId: 1, name: "Felwood", minLevel: 48, maxLevel: 55, faction: "contested", adtX: 34, adtY: 22 },
  { id: 490, mapId: 1, name: "Un'Goro Crater", minLevel: 48, maxLevel: 55, faction: "contested", adtX: 33, adtY: 45 },
  { id: 618, mapId: 1, name: "Winterspring", minLevel: 53, maxLevel: 60, faction: "contested", adtX: 38, adtY: 20 },
  { id: 1377, mapId: 1, name: "Silithus", minLevel: 55, maxLevel: 60, faction: "contested", adtX: 29, adtY: 46 },
  // Zephras Isle (mapId: 2991)
  { id: 299101, mapId: 2991, name: "Zephras Isle", minLevel: 55, maxLevel: 60, faction: "contested", adtX: 32, adtY: 32 },
];

/**
 * Project zone seeds into world lng/lat coordinates using each map's world offset.
 *
 * @param worldSizeAdt - World grid size in ADTs.
 * @param maps - Loaded continent map records.
 * @returns Projected {@link ZoneInfo} entries ready for {@link createZonesLayer}.
 */
export function buildDefaultZones(
  worldSizeAdt: number,
  maps: readonly ZoneMapOffset[],
): ZoneInfo[] {
  const byId = new Map(maps.map((m) => [m.id, m]));
  const out: ZoneInfo[] = [];
  for (const seed of ZONE_SEEDS) {
    const map = byId.get(seed.mapId);
    if (!map) {
      continue;
    }
    const [lng, lat] = cellToLngLat(map.worldX + seed.adtX, map.worldY + seed.adtY, worldSizeAdt);
    out.push({
      id: seed.id,
      mapId: seed.mapId,
      name: seed.name,
      minLevel: seed.minLevel,
      maxLevel: seed.maxLevel,
      faction: seed.faction,
      lng,
      lat,
    });
  }
  return out;
}
