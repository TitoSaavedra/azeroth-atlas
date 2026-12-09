import type { Logger } from '../core/logger.js';

/**
 * Runs GPU object creation inside a validation error scope, so a validation error is logged with the name of the
 * resource that caused it (map-renderer D5). The scope is popped asynchronously; the result is logged when it arrives.
 *
 * @param gpu - The device.
 * @param logger - Logger of the resource component.
 * @param resource - Resource id, recorded with any error.
 * @param create - Creates the GPU object.
 * @returns The value returned by `create`.
 * @throws Whatever `create` throws; the scope is still popped.
 */
export function withValidationScope<T>(gpu: GPUDevice, logger: Logger, resource: string, create: () => T): T {
  gpu.pushErrorScope('validation');
  let value: T;
  try {
    value = create();
  } finally {
    gpu.popErrorScope().then(
      (error: GPUError | null) => {
        if (error !== null) {
          logger.error('gpu.validation-error', new Error(error.message), { resource });
        }
      },
      (cause: unknown) => {
        logger.error('gpu.error-scope-failed', cause, { resource });
      },
    );
  }
  return value;
}
