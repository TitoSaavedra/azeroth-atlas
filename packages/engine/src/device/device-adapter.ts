import { EngineError } from "../core/errors.js";
import type { DeviceAdapter, DeviceLossInfo, GpuDeviceHandle } from "../core/device.js";
import type { Logger } from "../core/logger.js";

/** Attempts made to restore a lost device before giving up (map-renderer D4). */
export const RESTORE_ATTEMPTS = 3;

/** Base delay between restore attempts in milliseconds. The delay grows with each attempt. */
const RESTORE_BASE_DELAY_MS = 250;

/**
 * Creates the device adapter around the granted handle. It watches the device for loss, restores it through
 * `reacquire`, and tells subscribers so they can rebuild their GPU objects (map-renderer D4). Subscribers always read
 * the current device through {@link DeviceAdapter.gpu}.
 *
 * @param initial - The handle returned by `requestGpuDevice`.
 * @param logger - Logger of the device component.
 * @returns The adapter.
 */
export function createDeviceAdapter(initial: GpuDeviceHandle, logger: Logger): DeviceAdapter {
  let current: GpuDeviceHandle = initial;
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  const lostListeners = new Set<(info: DeviceLossInfo) => void>();
  const restoredListeners = new Set<(handle: GpuDeviceHandle) => void>();
  const failedListeners = new Set<(error: EngineError) => void>();

  /**
   * Starts watching a device: loss promise and uncaptured errors.
   *
   * @param handle - The device to watch.
   */
  const watch = (handle: GpuDeviceHandle): void => {
    handle.gpu.lost
      .then((info: GPUDeviceLostInfo) => {
        if (handle !== current || disposed) {
          return;
        }
        void onLost(handle, { reason: info.reason, message: info.message });
      })
      .catch((cause: unknown) => {
        logger.error("gpu.lost-watch-failed", cause);
      });
    handle.gpu.addEventListener("uncapturederror", (event: GPUUncapturedErrorEvent) => {
      logger.error("gpu.uncaptured-error", event.error, { message: event.error.message });
    });
  };

  /**
   * Handles a loss: notifies subscribers, then restores the device.
   *
   * @param lost - The handle that was lost.
   * @param info - The browser's loss information.
   */
  const onLost = async (lost: GpuDeviceHandle, info: DeviceLossInfo): Promise<void> => {
    if (info.reason === "destroyed") {
      logger.info("gpu.device-destroyed", { message: info.message });
      return;
    }
    logger.warn("gpu.device-lost", { reason: info.reason, message: info.message });
    for (const listener of lostListeners) {
      listener(info);
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= RESTORE_ATTEMPTS && !isDisposed(); attempt++) {
      try {
        const next = await logger.span("gpu.restore", { attempt }, () => lost.reacquire());
        if (isDisposed()) {
          next.gpu.destroy();
          return;
        }
        current = next;
        watch(next);
        logger.info("gpu.device-restored", { attempt });
        for (const listener of restoredListeners) {
          listener(next);
        }
        return;
      } catch (cause: unknown) {
        lastError = cause;
        logger.error("gpu.restore-attempt-failed", cause, { attempt });
        await delay(RESTORE_BASE_DELAY_MS * attempt);
      }
    }

    if (!disposed) {
      const error = new EngineError(
        "device-restore-failed",
        "the GPU device could not be restored",
        {
          attempts: RESTORE_ATTEMPTS,
        },
        { cause: lastError },
      );
      logger.error("gpu.restore-gave-up", error, { attempts: RESTORE_ATTEMPTS });
      for (const listener of failedListeners) {
        listener(error);
      }
    }
  };

  watch(initial);

  return {
    get gpu(): GPUDevice {
      return current.gpu;
    },
    get canvasFormat(): GPUTextureFormat {
      return current.canvasFormat;
    },
    get capabilities() {
      return current.capabilities;
    },
    onLost(listener: (info: DeviceLossInfo) => void): () => void {
      lostListeners.add(listener);
      return () => lostListeners.delete(listener);
    },
    onRestored(listener: (handle: GpuDeviceHandle) => void): () => void {
      restoredListeners.add(listener);
      return () => restoredListeners.delete(listener);
    },
    onRestoreFailed(listener: (error: EngineError) => void): () => void {
      failedListeners.add(listener);
      return () => failedListeners.delete(listener);
    },
    dispose(): void {
      disposed = true;
      lostListeners.clear();
      restoredListeners.clear();
      failedListeners.clear();
      current.gpu.destroy();
    },
  };
}

/**
 * Waits for a number of milliseconds.
 *
 * @param ms - Delay in milliseconds.
 * @returns Resolves after the delay.
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
