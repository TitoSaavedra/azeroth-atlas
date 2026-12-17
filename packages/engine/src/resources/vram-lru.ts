/**
 * Least-recently-used accounting of VRAM by bytes, per resource class.
 *
 * The LRU decides what to evict. It holds no GPU handles: the payload is generic, so the adapters (texture pool, buffer
 * pool) store their own objects and release them when the LRU reports an eviction. A resource touched in the current
 * frame is never evicted, which follows the allocation rule of `design.md` section 6.
 *
 * This module is pure.
 */

import type { ResourceClass } from "../core/resources.js";

/** Resource classes that have a VRAM budget and an LRU list (`spec-delta.md` F6). */
export const RESOURCE_CLASSES: readonly ResourceClass[] = [
  "imagery",
  "dem",
  "building-texture",
  "foliage-page",
  "instance-buffer",
  "near-mesh",
  "glyph-atlas",
  "icon-atlas",
  "id-buffer",
  "walkability",
];

/**
 * Starting VRAM budgets per class, in mebibytes. They are tuned in phase C on the Elwynn scenario. The foliage page
 * budget is larger than the 512 MB that made pages thrash in the WebGL2 renderer (`.me/research/perf-144fps`).
 */
export const DEFAULT_VRAM_BUDGET_MB: Readonly<Record<ResourceClass, number>> = Object.freeze({
  imagery: 512,
  dem: 128,
  "building-texture": 256,
  "foliage-page": 1024,
  "instance-buffer": 512,
  "near-mesh": 128,
  "glyph-atlas": 16,
  "icon-atlas": 16,
  "id-buffer": 64,
  walkability: 128,
});

/** An entry removed from the LRU, with what the caller needs to release it. */
export interface VramEviction<K, P> {
  /** Key of the evicted resource. */
  readonly key: K;
  /** Bytes the resource accounted for. */
  readonly bytes: number;
  /** Payload stored with the resource. */
  readonly payload: P;
}

/** Result of {@link VramLru.reserve}. */
export interface VramReserveResult<K, P> {
  /** `true` when the resource is now accounted for. `false` when it cannot fit even after evicting everything evictable. */
  readonly accepted: boolean;
  /** Resources removed to make room, least recently used first. Empty when `accepted` is `false`. */
  readonly evicted: VramEviction<K, P>[];
}

/** One LRU entry. */
interface Entry<P> {
  /** Accounted bytes. */
  bytes: number;
  /** Payload kept for the caller. */
  payload: P;
  /** Frame in which the entry was last used. */
  usedInFrame: number;
}

/**
 * LRU of resources with byte accounting and a byte budget.
 *
 * @typeParam K - Key type, for example a tile key.
 * @typeParam P - Payload type stored with each resource.
 */
export class VramLru<K, P> {
  /** Entries in recency order: the first entry is the least recently used. */
  private readonly entries = new Map<K, Entry<P>>();
  /** Budget in bytes. */
  private budget: number;
  /** Bytes accounted for all entries. */
  private used = 0;
  /** Current frame number, advanced by {@link VramLru.beginFrame}. */
  private frame = 0;

  /**
   * Creates an LRU.
   *
   * @param budgetBytes - Budget in bytes, `>= 0`.
   * @throws {RangeError} When the budget is negative or not finite.
   */
  constructor(budgetBytes: number) {
    this.budget = checkBudget(budgetBytes);
  }

  /**
   * Starts a frame. Eviction protection applies only to resources touched (by `touch` or `reserve`) in the current frame.
   */
  beginFrame(): void {
    this.frame += 1;
  }

  /**
   * Tells whether a key is accounted for.
   *
   * @param key - Resource key.
   * @returns `true` when the resource is in the LRU.
   */
  has(key: K): boolean {
    return this.entries.has(key);
  }

  /**
   * Returns the payload of a resource and marks it as used in the current frame, which makes it most recently used
   * and protects it from eviction this frame.
   *
   * @param key - Resource key.
   * @returns The payload, or `undefined` when the resource is not in the LRU.
   */
  touch(key: K): P | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    this.entries.delete(key);
    entry.usedInFrame = this.frame;
    this.entries.set(key, entry);
    return entry.payload;
  }

  /**
   * Accounts for a resource of a given size. An existing key is resized and moved to the most recent position. Otherwise
   * the least recently used resources that were not used in the current frame are evicted until the new size fits. When
   * even that is not enough, nothing is evicted and `accepted` is `false`.
   *
   * @param key - Resource key.
   * @param bytes - Size of the resource in bytes, `>= 0`.
   * @param payload - Payload stored with the resource.
   * @returns Whether the resource was accepted, and the evictions the caller must release.
   * @throws {RangeError} When the size is negative or not finite.
   */
  reserve(key: K, bytes: number, payload: P): VramReserveResult<K, P> {
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new RangeError(`resource size must be a non-negative number of bytes, got ${bytes}`);
    }
    const existing = this.entries.get(key);
    const freed = existing === undefined ? 0 : existing.bytes;
    const evictable = this.evictableBytes(key);
    if (this.used - freed - evictable + bytes > this.budget) {
      return { accepted: false, evicted: [] };
    }

    if (existing !== undefined) {
      this.entries.delete(key);
      this.used -= existing.bytes;
    }
    const evicted = this.evictUntil(this.budget - bytes, undefined);
    this.entries.set(key, { bytes, payload, usedInFrame: this.frame });
    this.used += bytes;
    return { accepted: true, evicted };
  }

  /**
   * Removes a resource without reporting it as an eviction. Unknown keys are ignored.
   *
   * @param key - Resource key.
   * @returns The removed payload, or `undefined` when the key was not present.
   */
  remove(key: K): P | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    this.entries.delete(key);
    this.used -= entry.bytes;
    return entry.payload;
  }

  /**
   * Changes the budget and evicts least recently used resources until the total fits, skipping resources used in the
   * current frame.
   *
   * @param budgetBytes - New budget in bytes, `>= 0`.
   * @returns The evictions the caller must release.
   * @throws {RangeError} When the budget is negative or not finite.
   */
  setBudget(budgetBytes: number): VramEviction<K, P>[] {
    this.budget = checkBudget(budgetBytes);
    return this.evictUntil(this.budget, undefined);
  }

  /**
   * Returns the budget in bytes.
   *
   * @returns The budget.
   */
  budgetBytes(): number {
    return this.budget;
  }

  /**
   * Returns the bytes accounted for.
   *
   * @returns The total of all entries.
   */
  usedBytes(): number {
    return this.used;
  }

  /**
   * Returns the number of resources accounted for.
   *
   * @returns The count.
   */
  count(): number {
    return this.entries.size;
  }

  /**
   * Returns the keys in recency order, least recently used first.
   *
   * @returns The keys.
   */
  keys(): K[] {
    return [...this.entries.keys()];
  }

  /**
   * Returns the bytes of one resource.
   *
   * @param key - Resource key.
   * @returns The bytes, or `undefined` when the key is not present.
   */
  bytesOf(key: K): number | undefined {
    return this.entries.get(key)?.bytes;
  }

  /**
   * Sums the bytes of resources that may be evicted now: all except the protected key and those used this frame.
   *
   * @param protectedKey - Key that must not be counted, or `undefined`.
   * @returns The evictable bytes.
   */
  private evictableBytes(protectedKey: K | undefined): number {
    let total = 0;
    for (const [key, entry] of this.entries) {
      if (key !== protectedKey && entry.usedInFrame !== this.frame) {
        total += entry.bytes;
      }
    }
    return total;
  }

  /**
   * Evicts least recently used resources, skipping those used in the current frame and the protected key, until the
   * accounted total is at most `target`.
   *
   * @param target - Byte total to reach.
   * @param protectedKey - Key that must not be evicted, or `undefined`.
   * @returns The evicted entries in eviction order.
   */
  private evictUntil(target: number, protectedKey: K | undefined): VramEviction<K, P>[] {
    const evicted: VramEviction<K, P>[] = [];
    for (const [key, entry] of this.entries) {
      if (this.used <= target) {
        break;
      }
      if (key === protectedKey || entry.usedInFrame === this.frame) {
        continue;
      }
      this.entries.delete(key);
      this.used -= entry.bytes;
      evicted.push({ key, bytes: entry.bytes, payload: entry.payload });
    }
    return evicted;
  }
}

/**
 * A set of LRUs, one per resource class, with budgets from {@link DEFAULT_VRAM_BUDGET_MB} unless overridden.
 *
 * @typeParam K - Key type.
 * @typeParam P - Payload type.
 * @param overridesMb - Budgets in mebibytes to use instead of the defaults.
 * @returns One LRU per resource class.
 * @throws {RangeError} When a budget is negative or not finite.
 */
export function createClassLrus<K, P>(
  overridesMb: Partial<Record<ResourceClass, number>> = {},
): Record<ResourceClass, VramLru<K, P>> {
  const mib = 1024 * 1024;
  const result = {} as Record<ResourceClass, VramLru<K, P>>;
  for (const resourceClass of RESOURCE_CLASSES) {
    const budgetMb = overridesMb[resourceClass] ?? DEFAULT_VRAM_BUDGET_MB[resourceClass];
    result[resourceClass] = new VramLru<K, P>(checkBudget(budgetMb * mib));
  }
  return result;
}

/**
 * Checks a budget value.
 *
 * @param bytes - Budget in bytes.
 * @returns The same value.
 * @throws {RangeError} When the value is negative or not finite.
 */
function checkBudget(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError(`VRAM budget must be a non-negative number of bytes, got ${bytes}`);
  }
  return bytes;
}
