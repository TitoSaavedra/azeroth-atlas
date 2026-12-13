/** Entry stored in the pick table for one allocated pick id. */
export interface PickEntry {
  /** Layer that owns the feature. */
  readonly layerId: string;
  /** Feature id inside the layer. */
  readonly featureId: number;
}

/**
 * Frame-scoped registry mapping monotonic uint32 pick ids (`>= 1`) to layer features.
 * `0` is reserved for empty/background pixels.
 */
export interface PickRegistry {
  /**
   * Allocates a monotonic uint32 pick id (`>= 1`) for a layer feature.
   *
   * @param layerId - Layer that owns the feature.
   * @param featureId - Numeric feature id inside the layer.
   * @returns Allocated uint32 pick id (`>= 1`).
   */
  register(layerId: string, featureId: number): number;
  /**
   * Looks up the feature registered for a pick id.
   *
   * @param pickId - Pick id read from the `r32uint` ID buffer.
   * @returns The entry, or `null` when `pickId` is `0` or unknown.
   */
  lookup(pickId: number): PickEntry | null;
  /**
   * Clears all registered pick entries for the next picking pass.
   */
  reset(): void;
}

/** A picked feature returned by {@link PickService.pick}. */
export interface PickResult {
  /** Layer that owns the feature. */
  readonly layerId: string;
  /** Feature id inside the layer. */
  readonly featureId: number;
  /** World X in yards at the picked pixel. */
  readonly worldX: number;
  /** World Y in yards at the picked pixel. */
  readonly worldY: number;
  /**
   * The 3D point of the picked pixel, unprojected from its depth (engine-plane yards, displayed yards), or `null`
   * for a background depth or a failed unprojection. When set, `worldX` and `worldY` equal `surface.x` and
   * `surface.y`; when `null` they keep the `z = 0` ground intersection.
   */
  readonly surface: { readonly x: number; readonly y: number; readonly displayedZ: number } | null;
}

/**
 * Picking service (map-renderer K1 and K2). The engine exposes it through `Engine.pick`.
 */
export interface PickService {
  /**
   * Returns the feature under a canvas pixel. Resolves after one frame of latency (K2).
   *
   * @param x - Canvas X in CSS pixels.
   * @param y - Canvas Y in CSS pixels.
   * @returns The feature, or `null` when nothing is under the pixel.
   */
  pick(x: number, y: number): Promise<PickResult | null>;
  /** Releases pending requests. */
  dispose(): void;
}
