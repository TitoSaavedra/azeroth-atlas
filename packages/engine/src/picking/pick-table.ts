/**
 * Pure frame-scoped pick ID table mapping monotonic `uint32` IDs (`>= 1`) to `{ layerId, featureId }`.
 * `0` is reserved for empty/background pixels in the `r32uint` ID buffer.
 *
 * This module is pure and never references WebGPU or DOM globals.
 */

import type { PickEntry, PickRegistry } from "../core/picking.js";

/** Maximum valid `uint32` pick ID. */
const MAX_UINT32 = 0xffff_ffff;

/**
 * Pure table of pick IDs allocated during one `"picking"` render pass.
 */
export class PickTable implements PickRegistry {
  /** Entries indexed by `pickId - 1`. */
  private readonly entries: PickEntry[] = [];

  /**
   * Allocates the next monotonic `uint32` pick ID (`>= 1`) for a layer feature.
   *
   * @param layerId - Layer that owns the feature.
   * @param featureId - Numeric feature ID inside the layer.
   * @returns Allocated `uint32` pick ID (`>= 1`).
   * @throws {RangeError} When `layerId` is empty, `featureId` is not finite, or the table overflows `uint32`.
   */
  register(layerId: string, featureId: number): number {
    if (layerId.length === 0) {
      throw new RangeError("pick layerId must not be empty");
    }
    if (!Number.isFinite(featureId)) {
      throw new RangeError(`pick featureId must be finite, got ${String(featureId)}`);
    }
    if (this.entries.length >= MAX_UINT32) {
      throw new RangeError("pick table overflowed uint32 capacity");
    }
    this.entries.push({ layerId, featureId });
    return this.entries.length;
  }

  /**
   * Resolves a `uint32` pick ID back to its `{ layerId, featureId }` entry.
   *
   * @param pickId - ID read from the `r32uint` ID buffer.
   * @returns The registered entry, or `null` for `0` (background) or unknown IDs.
   */
  lookup(pickId: number): PickEntry | null {
    if (!Number.isInteger(pickId) || pickId < 1 || pickId > this.entries.length) {
      return null;
    }
    const entry = this.entries[pickId - 1];
    return entry ?? null;
  }

  /**
   * Clears all registered pick IDs for the next picking pass.
   */
  reset(): void {
    this.entries.length = 0;
  }

  /**
   * Number of entries currently registered.
   *
   * @returns Entry count.
   */
  get size(): number {
    return this.entries.length;
  }
}

/**
 * Creates a new pure {@link PickTable}.
 *
 * @returns An empty pick table.
 */
export function createPickTable(): PickTable {
  return new PickTable();
}
