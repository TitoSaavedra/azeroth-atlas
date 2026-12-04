import type { MapsResponse } from "../api/types";
import {
  CONTINENT_FIT_PADDING_PX,
  continentCellRect,
  FIT_PADDING_PX,
  toPlacedMap,
  toWorldDescriptor,
  type PlacedMap,
  type ViewId,
  type WorldDescriptor,
} from "./world-geometry";

/**
 * What the app shows, derived from the API response.
 */
export type WorldView =
  | { readonly kind: "empty" }
  | { readonly kind: "incomplete"; readonly id: number }
  | { readonly kind: "world"; readonly world: WorldDescriptor; readonly maps: readonly PlacedMap[] };

/**
 * Derive the view from `GET /api/maps`.
 *
 * No map imported is `empty`. A world without an import time, or with no map that has its layout and bounds (for example
 * a row from before the world layout), is `incomplete`: the owner is told to import again. Otherwise the world is shown
 * with every complete map.
 *
 * @param response - The body of `GET /api/maps`.
 * @returns The view to render.
 */
export function deriveWorldView(response: MapsResponse): WorldView {
  const { world, maps } = response;
  if (maps.length === 0) {
    return { kind: "empty" };
  }
  const descriptor = toWorldDescriptor(world);
  const placed = maps.map(toPlacedMap).filter((map): map is PlacedMap => map !== null);
  const first = maps[0];
  if (descriptor === null || placed.length === 0) {
    return { kind: "incomplete", id: first ? first.id : -1 };
  }
  return { kind: "world", world: descriptor, maps: placed };
}

/**
 * The picker key of a view: `"world"`, or the map id. Keys are strings because the picker is generic.
 *
 * @param view - The view.
 * @returns The key of the view.
 */
export function viewKey(view: ViewId): string {
  return view === "world" ? "world" : String(view);
}

/**
 * Inverse of {@link viewKey}.
 *
 * @param key - A picker key.
 * @returns `"world"`, or the map id the key holds.
 */
export function parseViewKey(key: string): ViewId {
  return key === "world" ? "world" : Number(key);
}

/**
 * Order view ids geographically from west to east with `"world"` at the midpoint.
 *
 * Uses each continent's mainland west edge ({@link continentCellRect}) so the picker mirrors the on-screen map
 * layout (e.g. `[Kalimdor, "world", Eastern Kingdoms]`).
 *
 * @param maps - Complete placed maps to order.
 * @returns Ordered view ids with `"world"` inserted at `Math.floor(sorted.length / 2)`.
 */
export function orderedViewIds(maps: readonly PlacedMap[]): ViewId[] {
  const sorted: ViewId[] = [...maps]
    .sort((a, b) => continentCellRect(a).west - continentCellRect(b).west)
    .map((map) => map.id);
  sorted.splice(Math.floor(sorted.length / 2), 0, "world");
  return sorted;
}

/**
 * Return the viewport fit padding for a view: tighter for a single continent, default for the world view.
 *
 * @param view - `"world"` or a continent id.
 * @returns Padding in CSS pixels.
 */
export function fitPaddingForView(view: ViewId): number {
  return view === "world" ? FIT_PADDING_PX : CONTINENT_FIT_PADDING_PX;
}
