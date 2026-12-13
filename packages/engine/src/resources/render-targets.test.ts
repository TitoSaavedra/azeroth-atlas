import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Logger } from "../core/logger.js";
import { PICK_DEPTH_SOURCE } from "../tiles/overlay-variants.js";
import { createRenderTargets } from "./render-targets.js";

const usageFlags = {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};
let saved: unknown;

/**
 * Creates a silent logger.
 *
 * @returns Logger whose methods do nothing.
 */
function silentLogger(): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
    span: <T>(_name: string, _fields: Record<string, unknown>, fn: () => T): T => fn(),
    traceparent: () => undefined,
  };
  return logger;
}

/**
 * Creates a fake device recording texture descriptors.
 *
 * @returns Device and the recorded descriptors.
 */
function fakeDevice() {
  const created: GPUTextureDescriptor[] = [];
  const device = {
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      created.push(desc);
      return { destroy: vi.fn(), createView: vi.fn(() => ({})) } as unknown as GPUTexture;
    }),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
  } as unknown as GPUDevice;
  return { device, created };
}

describe("resources/render-targets depth usage", () => {
  beforeAll(() => {
    saved = (globalThis as Record<string, unknown>).GPUTextureUsage;
    (globalThis as Record<string, unknown>).GPUTextureUsage = usageFlags;
  });

  afterAll(() => {
    if (saved === undefined) {
      Reflect.deleteProperty(globalThis, "GPUTextureUsage");
    } else {
      (globalThis as Record<string, unknown>).GPUTextureUsage = saved;
    }
  });

  it("creates the depth texture with RENDER_ATTACHMENT | COPY_SRC for depth-copy", () => {
    const rig = fakeDevice();
    const targets = createRenderTargets(() => rig.device, silentLogger(), "depth-copy");
    targets.resize(640, 480);
    expect(rig.created[0]?.usage).toBe(usageFlags.RENDER_ATTACHMENT | usageFlags.COPY_SRC);
    expect(rig.created[0]?.format).toBe("depth32float");
    expect(targets.depthTexture).toBeDefined();
  });

  it("creates the depth texture with RENDER_ATTACHMENT only for r32float", () => {
    const rig = fakeDevice();
    const targets = createRenderTargets(() => rig.device, silentLogger(), "r32float");
    targets.resize(640, 480);
    expect(rig.created[0]?.usage).toBe(usageFlags.RENDER_ATTACHMENT);
  });

  it("follows PICK_DEPTH_SOURCE for the depth usage when no source is given", () => {
    const rig = fakeDevice();
    const targets = createRenderTargets(() => rig.device, silentLogger());
    targets.resize(640, 480);
    const expectedUsage =
      PICK_DEPTH_SOURCE === "depth-copy"
        ? usageFlags.RENDER_ATTACHMENT | usageFlags.COPY_SRC
        : usageFlags.RENDER_ATTACHMENT;
    expect(rig.created[0]?.usage).toBe(expectedUsage);
  });

  it("throws on depthTexture and depthView before resize", () => {
    const rig = fakeDevice();
    const targets = createRenderTargets(() => rig.device, silentLogger(), "depth-copy");
    expect(() => targets.depthTexture).toThrow();
    expect(() => targets.depthView).toThrow();
  });
});
