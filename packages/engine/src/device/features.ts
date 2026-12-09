import type { CompressedFamily } from '../core/device.js';
import type { TranscodeTarget } from '../core/workers.js';

/**
 * Optional features the engine asks for (map-renderer D1). A feature that the adapter lacks is not an error.
 */
export const REQUESTED_FEATURES: readonly string[] = [
  'timestamp-query',
  'texture-compression-bc',
  'texture-compression-astc',
  'texture-compression-etc2',
  'indirect-first-instance',
];

/**
 * Returns the requested features that the adapter offers. Only these may be passed as `requiredFeatures`, because
 * asking for an unsupported feature rejects the device request.
 *
 * @param available - Feature names the adapter reports.
 * @returns The subset of {@link REQUESTED_FEATURES} that is available, in request order.
 */
export function selectFeatures(available: ReadonlySet<string>): string[] {
  return REQUESTED_FEATURES.filter((name) => available.has(name));
}

/**
 * Chooses the compressed family for the granted features (decision D3: BC, then ASTC, then ETC2; D27: RGBA8 when none).
 *
 * @param granted - Feature names of the granted device.
 * @returns The family.
 */
export function chooseCompressedFamily(granted: ReadonlySet<string>): CompressedFamily {
  if (granted.has('texture-compression-bc')) {
    return 'bc';
  }
  if (granted.has('texture-compression-astc')) {
    return 'astc';
  }
  if (granted.has('texture-compression-etc2')) {
    return 'etc2';
  }
  return 'none';
}

/**
 * Maps a compressed family to the GPU format used for imagery and building textures.
 *
 * @param family - The chosen family.
 * @returns The texture format.
 */
export function textureFormatFor(family: CompressedFamily): GPUTextureFormat {
  switch (family) {
    case 'bc':
      return 'bc7-rgba-unorm';
    case 'astc':
      return 'astc-4x4-unorm';
    case 'etc2':
      return 'etc2-rgba8unorm';
    case 'none':
      return 'rgba8unorm';
  }
}

/**
 * Maps a compressed family to the Basis transcode target of `ktx2` jobs.
 *
 * @param family - The chosen family.
 * @returns The transcode target.
 */
export function transcodeTargetFor(family: CompressedFamily): TranscodeTarget {
  switch (family) {
    case 'bc':
      return 'bc7-rgba';
    case 'astc':
      return 'astc-4x4';
    case 'etc2':
      return 'etc2-rgba8';
    case 'none':
      return 'rgba32';
  }
}

/**
 * Lists the warnings that follow from the granted features. Shown in the stats snapshot.
 *
 * @param family - The chosen family.
 * @returns English warning texts; empty when nothing is worth reporting.
 */
export function capabilityWarnings(family: CompressedFamily): string[] {
  if (family === 'none') {
    return ['No compressed texture format is available; imagery uses RGBA8 within the VRAM budget.'];
  }
  return [];
}
