import type { EngineError } from './errors.js';

/** Compressed texture family chosen for this device (map-renderer D6, decision D3: BC, then ASTC, then ETC2). */
export type CompressedFamily = 'bc' | 'astc' | 'etc2' | 'none';

/** Identity of the GPU adapter, as the browser reports it. Empty strings when the browser hides a field. */
export interface AdapterIdentity {
  /** GPU vendor name. */
  readonly vendor: string;
  /** GPU architecture name. */
  readonly architecture: string;
  /** Device name. */
  readonly device: string;
  /** Free-text description. */
  readonly description: string;
}

/** Limits the engine relies on. Values come from `device.limits` after the device is granted. */
export interface GpuLimitsUsed {
  /** Largest 2D texture side. */
  readonly maxTextureDimension2D: number;
  /** Largest array layer count of a 2D texture (256 by default). */
  readonly maxTextureArrayLayers: number;
  /** Largest buffer in bytes. */
  readonly maxBufferSize: number;
  /** Largest storage buffer binding in bytes. */
  readonly maxStorageBufferBindingSize: number;
}

/**
 * Capability report of the granted device (map-renderer D2). Public as `Engine.capabilities`.
 */
export interface GpuCapabilities {
  /** Adapter identity. */
  readonly adapter: AdapterIdentity;
  /** Features that were granted to the device. */
  readonly enabledFeatures: readonly string[];
  /** Compressed family in use. `none` means RGBA8 fallback (D27). */
  readonly compressedFamily: CompressedFamily;
  /** Texture format used for imagery and building textures. */
  readonly textureFormat: GPUTextureFormat;
  /** Limits the engine uses. */
  readonly limits: GpuLimitsUsed;
  /** `true` when `timestamp-query` was granted, so GPU pass times can be measured. */
  readonly timestampQuery: boolean;
  /** `true` when `indirect-first-instance` was granted. `false` selects the per-draw uniform path (map-renderer Y4). */
  readonly indirectFirstInstance: boolean;
  /** Non-fatal notes, such as the RGBA8 fallback. Shown as a stats warning. */
  readonly warnings: readonly string[];
}

/**
 * A granted device plus what the engine needs to use it. Returned by `requestGpuDevice`.
 */
export interface GpuDeviceHandle {
  /** The WebGPU device. Replaced after a device loss, see {@link GpuDeviceHandle.reacquire}. */
  readonly gpu: GPUDevice;
  /** Preferred canvas format of the browser. */
  readonly canvasFormat: GPUTextureFormat;
  /** Capability report of this device. */
  readonly capabilities: GpuCapabilities;
  /**
   * Requests a new adapter and device after a loss (map-renderer D4).
   *
   * @returns A new handle. Rejects with an `EngineError` (`device-restore-failed`) when no device can be granted.
   */
  readonly reacquire: () => Promise<GpuDeviceHandle>;
}

/** Information about a device loss, passed to listeners. */
export interface DeviceLossInfo {
  /** `unknown` for a driver or GPU reset, `destroyed` when the page destroyed the device on purpose. */
  readonly reason: 'unknown' | 'destroyed';
  /** Browser message. */
  readonly message: string;
}

/**
 * Owns the current device and reacts to losses (map-renderer D4). Subscribers always read the current `gpu`.
 */
export interface DeviceAdapter {
  /** The current GPU device. Changes after a successful restore. */
  readonly gpu: GPUDevice;
  /** Preferred canvas format. */
  readonly canvasFormat: GPUTextureFormat;
  /** Capabilities of the current device. */
  readonly capabilities: GpuCapabilities;
  /**
   * Subscribes to device losses.
   *
   * @param listener - Called once per loss, before the restore attempt.
   * @returns A function that removes the listener.
   */
  onLost(listener: (info: DeviceLossInfo) => void): () => void;
  /**
   * Subscribes to successful restores. Pools rebuild their objects here.
   *
   * @param listener - Called with the new handle after the device is replaced.
   * @returns A function that removes the listener.
   */
  onRestored(listener: (handle: GpuDeviceHandle) => void): () => void;
  /**
   * Subscribes to a failed restore, after every attempt.
   *
   * @param listener - Called once with the final error (`device-restore-failed`).
   * @returns A function that removes the listener.
   */
  onRestoreFailed(listener: (error: EngineError) => void): () => void;
  /** Destroys the current device and removes all listeners. */
  dispose(): void;
}
