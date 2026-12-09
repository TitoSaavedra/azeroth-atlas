import type {
  ResourceClass,
  ResourceDescriptor,
  ResourceRegistry,
} from '../core/resources.js';

/** Every resource class, so byte totals always list all of them. */
const ALL_CLASSES: readonly ResourceClass[] = [
  'imagery',
  'dem',
  'building-texture',
  'foliage-page',
  'instance-buffer',
  'near-mesh',
  'glyph-atlas',
  'icon-atlas',
  'id-buffer',
];

/**
 * Creates the descriptor registry (design section 6). It holds no GPU objects, so it survives a device loss and is the
 * source the pools replay from.
 *
 * @returns An empty registry.
 */
export function createRegistry(): ResourceRegistry {
  const byId = new Map<string, ResourceDescriptor>();
  return {
    register(descriptor: ResourceDescriptor): void {
      byId.set(descriptor.id, descriptor);
    },
    remove(id: string): void {
      byId.delete(id);
    },
    get(id: string): ResourceDescriptor | undefined {
      return byId.get(id);
    },
    inCreationOrder(): readonly ResourceDescriptor[] {
      const all = [...byId.values()];
      const buffers = all.filter((d) => d.kind === 'buffer');
      const textures = all.filter((d) => d.kind === 'texture');
      return [...buffers, ...textures];
    },
    bytesByClass(): Readonly<Record<ResourceClass, number>> {
      const totals = Object.fromEntries(ALL_CLASSES.map((c) => [c, 0])) as Record<ResourceClass, number>;
      for (const descriptor of byId.values()) {
        totals[descriptor.class] += descriptor.bytes;
      }
      return totals;
    },
  };
}
