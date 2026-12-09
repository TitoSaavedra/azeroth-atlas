import { trace, type Tracer } from "@opentelemetry/api";
import { EngineError } from "../core/errors.js";
import type { AdapterIdentity, GpuCapabilities, GpuDeviceHandle, GpuLimitsUsed } from "../core/device.js";
import type { LogSink, Logger } from "../core/logger.js";
import { createLogger } from "../log/logger.js";
import { createConsoleSink } from "../log/console-sink.js";
import { capabilityWarnings, chooseCompressedFamily, selectFeatures, textureFormatFor } from "./features.js";

/** Instrumentation scope of the engine's spans. */
const SCOPE = "@wowmap/engine";

/**
 * Options of {@link requestGpuDevice}. Both are optional; the engine's own logger takes over after `createEngine`.
 */
export interface DeviceRequestOptions {
  /** Destination of the device-request logs. Defaults to the console. */
  readonly logSink?: LogSink;
  /** Tracer for the request span. Defaults to the tracer of the application's registered provider, if any. */
  readonly tracer?: Tracer;
}

/**
 * Requests a WebGPU adapter and device with the high-performance preference and the optional features of map-renderer
 * D1. It may run before the canvas exists, so the UI can start the request during boot (map-renderer L2).
 *
 * @param options - Optional log destination and tracer.
 * @returns The granted device with its capability report.
 * @throws {EngineError} `webgpu-unavailable` when `navigator.gpu` is missing (D3), `adapter-unavailable` when no
 * adapter is returned, `device-request-failed` when the device request rejects.
 */
export function requestGpuDevice(options: DeviceRequestOptions = {}): Promise<GpuDeviceHandle> {
  const logger = createLogger({
    sinks: [options.logSink ?? createConsoleSink()],
    tracer: options.tracer ?? trace.getTracer(SCOPE),
    nowMs: () => performance.now(),
    minLevel: "debug",
    baseFields: { component: "device" },
  });
  return logger.span("gpu.request-device", {}, () => acquireDevice(logger));
}

/**
 * Performs one adapter and device request and builds the handle. Used for the first request and for every restore.
 *
 * @param logger - Logger of the device component.
 * @returns The granted handle.
 * @throws {EngineError} As documented on {@link requestGpuDevice}.
 */
export async function acquireDevice(logger: Logger): Promise<GpuDeviceHandle> {
  const gpu = (navigator as { readonly gpu?: GPU }).gpu;
  if (!gpu) {
    throw new EngineError("webgpu-unavailable", "navigator.gpu is not available in this browser");
  }

  let adapter: GPUAdapter | null;
  try {
    adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  } catch (cause: unknown) {
    throw new EngineError("adapter-unavailable", "requestAdapter rejected", {}, { cause });
  }
  if (!adapter) {
    throw new EngineError("adapter-unavailable", "requestAdapter returned no adapter");
  }

  const requiredFeatures = selectFeatures(adapter.features);
  logger.debug("gpu.features-requested", { requiredFeatures: requiredFeatures.join(",") });

  let device: GPUDevice;
  try {
    device = await adapter.requestDevice({ requiredFeatures: requiredFeatures as GPUFeatureName[] });
  } catch (cause: unknown) {
    throw new EngineError("device-request-failed", "requestDevice rejected", {}, { cause });
  }

  const granted = new Set<string>(device.features);
  const family = chooseCompressedFamily(granted);
  const capabilities: GpuCapabilities = {
    adapter: identify(adapter),
    enabledFeatures: [...granted],
    compressedFamily: family,
    textureFormat: textureFormatFor(family),
    limits: readLimits(device),
    timestampQuery: granted.has("timestamp-query"),
    indirectFirstInstance: granted.has("indirect-first-instance"),
    warnings: capabilityWarnings(family),
  };

  for (const warning of capabilities.warnings) {
    logger.warn("gpu.capability-warning", { message: warning });
  }
  logger.info("gpu.device-granted", {
    compressedFamily: family,
    timestampQuery: capabilities.timestampQuery,
    indirectFirstInstance: capabilities.indirectFirstInstance,
  });

  return {
    gpu: device,
    canvasFormat: gpu.getPreferredCanvasFormat(),
    capabilities,
    reacquire: () => acquireDevice(logger),
  };
}

/**
 * Copies the adapter identity. Browsers that hide a field give an empty string.
 *
 * @param adapter - The granted adapter.
 * @returns The identity.
 */
function identify(adapter: GPUAdapter): AdapterIdentity {
  const info = adapter.info as Partial<GPUAdapterInfo> | undefined;
  return {
    vendor: info?.vendor ?? "",
    architecture: info?.architecture ?? "",
    device: info?.device ?? "",
    description: info?.description ?? "",
  };
}

/**
 * Reads the limits the engine uses.
 *
 * @param device - The granted device.
 * @returns The limits.
 */
function readLimits(device: GPUDevice): GpuLimitsUsed {
  return {
    maxTextureDimension2D: device.limits.maxTextureDimension2D,
    maxTextureArrayLayers: device.limits.maxTextureArrayLayers,
    maxBufferSize: device.limits.maxBufferSize,
    maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
  };
}
