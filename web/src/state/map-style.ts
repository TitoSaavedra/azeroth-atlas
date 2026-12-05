/**
 * Visual treatment of the 2.5D map.
 *
 * `"clean"` keeps the cartographic look: flat building colours without photo textures, no foliage, calmer water and
 * a softer hillshade. `"realistic"` shows every baked detail (textured buildings, trees and the full liquid shaders).
 */
export type MapStyle = "clean" | "realistic";

/** Style shown on a first visit: the clean cartographic look. */
export const DEFAULT_MAP_STYLE: MapStyle = "clean";

/** `localStorage` key that remembers the chosen map style. */
const STORAGE_KEY = "wowmap.style";

/**
 * Check whether an unknown value is a valid {@link MapStyle}.
 *
 * @param value - Value read from storage or a UI event.
 * @returns True when the value is `"clean"` or `"realistic"`.
 */
export function isMapStyle(value: unknown): value is MapStyle {
  return value === "clean" || value === "realistic";
}

/**
 * Read the remembered map style, falling back to {@link DEFAULT_MAP_STYLE}.
 *
 * Storage can be unavailable (private windows, blocked cookies) or hold an old value; both cases fall back to the
 * default instead of failing.
 *
 * @returns The stored style, or the default clean style.
 */
export function readStoredMapStyle(): MapStyle {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isMapStyle(stored) ? stored : DEFAULT_MAP_STYLE;
  } catch {
    return DEFAULT_MAP_STYLE;
  }
}

/**
 * Remember the chosen map style for the next visit.
 *
 * @param style - Style selected in the Options menu.
 */
export function storeMapStyle(style: MapStyle): void {
  try {
    localStorage.setItem(STORAGE_KEY, style);
  } catch {
    // Private windows or blocked storage: the style still applies for this session.
  }
}
