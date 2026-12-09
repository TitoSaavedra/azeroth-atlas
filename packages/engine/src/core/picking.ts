/** A picked feature. The stub returns `null` until the picking pass exists (map-renderer K1, phase D). */
export interface PickResult {
  /** Layer that owns the feature. */
  readonly layerId: string;
  /** Feature id inside the layer. */
  readonly featureId: number;
  /** World X in yards at the picked pixel. */
  readonly worldX: number;
  /** World Y in yards at the picked pixel. */
  readonly worldY: number;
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
