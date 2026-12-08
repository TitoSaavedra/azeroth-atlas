import type { TransportKind, TransportRoute } from "./transport-layer";
import { cellToLngLat } from "./world-geometry";
import type { ZoneMapOffset } from "./zones-data";

interface RouteEndpoint {
  readonly mapId: number;
  readonly adtX: number;
  readonly adtY: number;
  readonly label: string;
}

interface RawRouteSeed {
  readonly id: string;
  readonly kind: TransportKind;
  readonly from: RouteEndpoint;
  readonly to: RouteEndpoint;
}

const ROUTE_SEEDS: readonly RawRouteSeed[] = [
  // Boats
  {
    id: "boat-menethil-theramore",
    kind: "boat",
    from: { mapId: 0, adtX: 35.5, adtY: 36.8, label: "Puerto de Menethil" },
    to: { mapId: 1, adtX: 39.2, adtY: 39.2, label: "Isla Theramore" },
  },
  {
    id: "boat-menethil-auberdine",
    kind: "boat",
    from: { mapId: 0, adtX: 35.5, adtY: 36.8, label: "Puerto de Menethil" },
    to: { mapId: 1, adtX: 30.8, adtY: 19.6, label: "Auberdine" },
  },
  {
    id: "boat-bootybay-ratchet",
    kind: "boat",
    from: { mapId: 0, adtX: 30.2, adtY: 57.2, label: "Bahía del Botín" },
    to: { mapId: 1, adtX: 38.2, adtY: 35.6, label: "Trinquete" },
  },
  {
    id: "boat-auberdine-ruttheran",
    kind: "boat",
    from: { mapId: 1, adtX: 30.8, adtY: 19.6, label: "Auberdine" },
    to: { mapId: 1, adtX: 30.5, adtY: 16.0, label: "Aldea Rut'theran" },
  },
  // Zeppelins
  {
    id: "zep-orgrimmar-undercity",
    kind: "zeppelin",
    from: { mapId: 1, adtX: 39.6, adtY: 30.4, label: "Orgrimmar" },
    to: { mapId: 0, adtX: 30.4, adtY: 26.8, label: "Entrañas" },
  },
  {
    id: "zep-orgrimmar-gromgol",
    kind: "zeppelin",
    from: { mapId: 1, adtX: 39.6, adtY: 30.4, label: "Orgrimmar" },
    to: { mapId: 0, adtX: 30.0, adtY: 54.6, label: "Campamento Grom'gol" },
  },
  {
    id: "zep-undercity-gromgol",
    kind: "zeppelin",
    from: { mapId: 0, adtX: 30.4, adtY: 26.8, label: "Entrañas" },
    to: { mapId: 0, adtX: 30.0, adtY: 54.6, label: "Campamento Grom'gol" },
  },
  // Core Flight Paths
  {
    id: "flight-sw-if",
    kind: "flight",
    from: { mapId: 0, adtX: 30.8, adtY: 48.2, label: "Ventormenta" },
    to: { mapId: 0, adtX: 33.4, adtY: 40.6, label: "Forjaz" },
  },
  {
    id: "flight-if-menethil",
    kind: "flight",
    from: { mapId: 0, adtX: 33.4, adtY: 40.6, label: "Forjaz" },
    to: { mapId: 0, adtX: 35.5, adtY: 36.8, label: "Puerto de Menethil" },
  },
  {
    id: "flight-sw-bootybay",
    kind: "flight",
    from: { mapId: 0, adtX: 30.8, adtY: 48.2, label: "Ventormenta" },
    to: { mapId: 0, adtX: 30.2, adtY: 57.2, label: "Bahía del Botín" },
  },
  {
    id: "flight-uc-lh",
    kind: "flight",
    from: { mapId: 0, adtX: 30.4, adtY: 26.8, label: "Entrañas" },
    to: { mapId: 0, adtX: 38.6, adtY: 27.6, label: "Capilla de la Esperanza de la Luz" },
  },
  {
    id: "flight-org-xr",
    kind: "flight",
    from: { mapId: 1, adtX: 39.6, adtY: 30.4, label: "Orgrimmar" },
    to: { mapId: 1, adtX: 36.4, adtY: 34.8, label: "El Cruce" },
  },
  {
    id: "flight-xr-tb",
    kind: "flight",
    from: { mapId: 1, adtX: 36.4, adtY: 34.8, label: "El Cruce" },
    to: { mapId: 1, adtX: 32.0, adtY: 34.4, label: "Cima del Trueno" },
  },
  {
    id: "flight-xr-gad",
    kind: "flight",
    from: { mapId: 1, adtX: 36.4, adtY: 34.8, label: "El Cruce" },
    to: { mapId: 1, adtX: 37.8, adtY: 46.2, label: "Gadgetzan" },
  },
];

/**
 * Project boat, zeppelin, and core flight routes into world lng/lat coordinates.
 *
 * @param worldSizeAdt - World grid size in ADTs.
 * @param maps - Loaded continent map records.
 * @returns Projected {@link TransportRoute} entries ready for {@link createTransportLayer}.
 */
export function buildDefaultTransportRoutes(
  worldSizeAdt: number,
  maps: readonly ZoneMapOffset[],
): TransportRoute[] {
  const byId = new Map(maps.map((m) => [m.id, m]));
  const out: TransportRoute[] = [];
  for (const seed of ROUTE_SEEDS) {
    const fromMap = byId.get(seed.from.mapId);
    const toMap = byId.get(seed.to.mapId);
    if (!fromMap || !toMap) {
      continue;
    }
    const p1 = cellToLngLat(fromMap.worldX + seed.from.adtX, fromMap.worldY + seed.from.adtY, worldSizeAdt);
    const p2 = cellToLngLat(toMap.worldX + seed.to.adtX, toMap.worldY + seed.to.adtY, worldSizeAdt);
    out.push({
      id: seed.id,
      kind: seed.kind,
      fromLabel: seed.from.label,
      toLabel: seed.to.label,
      coordinates: [p1, p2],
    });
  }
  return out;
}
