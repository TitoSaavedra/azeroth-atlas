/**
 * Descriptor registry with per-class VRAM budgets (design section 6 and map-renderer F6).
 *
 * The registry holds descriptors, never GPU objects, so it survives a device loss and is the source the pools replay
 * from. Each class has its own LRU (`vram-lru.ts`) that accounts the descriptor bytes. When a registration does not fit,
 * the least recently used descriptors of that class that were not touched this frame are evicted, and `onEvict` is
 * called for each one so the composition root can release the GPU object through the pool.
 */

import type { Logger } from "../core/logger.js";
import type { ResourceClass, ResourceDescriptor, ResourceRegistry } from "../core/resources.js";
import { createClassLrus, RESOURCE_CLASSES } from "./vram-lru.js";

/**
 * Dependencies of {@link createRegistry}.
 */
export interface ResourceRegistryDeps {
  /** Logger of the resource component. Evictions are logged at `debug`, rejections at `warn`. */
  readonly logger: Logger;
  /**
   * Called once per evicted descriptor, after it was removed from the registry. The composition root uses it to release
   * the GPU object through the texture or buffer pool.
   */
  readonly onEvict: (descriptor: ResourceDescriptor) => void;
  /** Per-class budgets in mebibytes that replace the defaults of `DEFAULT_VRAM_BUDGET_MB`. */
  readonly budgetsMb?: Partial<Record<ResourceClass, number>>;
}

/**
 * Creates the descriptor registry with one LRU per resource class.
 *
 * @param deps - Logger, eviction callback and optional budget overrides.
 * @returns An empty registry.
 * @throws {RangeError} When a budget override is negative or not finite.
 */
export function createRegistry(deps: ResourceRegistryDeps): ResourceRegistry {
  const byId = new Map<string, ResourceDescriptor>();
  const lrus = createClassLrus<string, ResourceDescriptor>(deps.budgetsMb ?? {});

  return {
    register(descriptor: ResourceDescriptor): boolean {
      const previous = byId.get(descriptor.id);
      if (previous !== undefined && previous.class !== descriptor.class) {
        lrus[previous.class].remove(previous.id);
        byId.delete(previous.id);
      }

      const result = lrus[descriptor.class].reserve(descriptor.id, descriptor.bytes, descriptor);
      for (const eviction of result.evicted) {
        byId.delete(eviction.key);
        deps.logger.debug("resource.evicted", {
          id: eviction.key,
          class: descriptor.class,
          bytes: eviction.bytes,
        });
        deps.onEvict(eviction.payload);
      }
      if (!result.accepted) {
        deps.logger.warn("resource.rejected", {
          id: descriptor.id,
          class: descriptor.class,
          bytes: descriptor.bytes,
        });
        return false;
      }
      byId.set(descriptor.id, descriptor);
      return true;
    },
    remove(id: string): void {
      const descriptor = byId.get(id);
      if (descriptor === undefined) {
        return;
      }
      lrus[descriptor.class].remove(id);
      byId.delete(id);
    },
    get(id: string): ResourceDescriptor | undefined {
      return byId.get(id);
    },
    touch(id: string): ResourceDescriptor | undefined {
      const descriptor = byId.get(id);
      if (descriptor === undefined) {
        return undefined;
      }
      lrus[descriptor.class].touch(id);
      return descriptor;
    },
    beginFrame(): void {
      for (const resourceClass of RESOURCE_CLASSES) {
        lrus[resourceClass].beginFrame();
      }
    },
    inCreationOrder(): readonly ResourceDescriptor[] {
      const all = [...byId.values()];
      const buffers = all.filter((d) => d.kind === "buffer");
      const textures = all.filter((d) => d.kind === "texture");
      return [...buffers, ...textures];
    },
    bytesByClass(): Readonly<Record<ResourceClass, number>> {
      return Object.fromEntries(
        RESOURCE_CLASSES.map((resourceClass) => [resourceClass, lrus[resourceClass].usedBytes()]),
      ) as Record<ResourceClass, number>;
    },
  };
}
