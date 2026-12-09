import type { EngineError } from './errors.js';
import type { GpuCapabilities } from './device.js';

/** Event: the engine is ready to draw. */
export interface ReadyEvent {
  /** Discriminator. */
  readonly type: 'ready';
  /** Capabilities of the granted device. */
  readonly capabilities: GpuCapabilities;
}

/** Event: the device was lost. Restore starts. */
export interface DeviceLostEvent {
  /** Discriminator. */
  readonly type: 'device-lost';
  /** Loss reason from the browser. */
  readonly reason: 'unknown' | 'destroyed';
}

/** Event: the device was restored and every resource was recreated. */
export interface DeviceRestoredEvent {
  /** Discriminator. */
  readonly type: 'device-restored';
}

/** Event: a per-frame budget was exceeded in a frame. Informational; the work moves to the next frame. */
export interface BudgetExceededEvent {
  /** Discriminator. */
  readonly type: 'budget-exceeded';
  /** Budget that was exceeded. */
  readonly budget: 'upload-bytes' | 'cpu-ms';
  /** Amount used in the frame. */
  readonly used: number;
}

/** Event: an error that the application should show or log. */
export interface ErrorEvent {
  /** Discriminator. */
  readonly type: 'error';
  /** The typed error. */
  readonly error: EngineError;
}

/** Everything the engine reports through `EngineOptions.events`. */
export type EngineEvent = ReadyEvent | DeviceLostEvent | DeviceRestoredEvent | BudgetExceededEvent | ErrorEvent;
