import { describe, expect, it } from "vitest";
import type { Logger } from "../core/logger.js";
import type { BufferDescriptor } from "../core/resources.js";
import { createRegistry } from "./registry.js";
import { DEFAULT_VRAM_BUDGET_MB } from "./vram-lru.js";

const MIB = 1024 * 1024;

/**
 * Builds a logger that drops everything.
 *
 * @returns A silent logger.
 */
function createSilentLogger(): Logger {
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
 * Builds a synthetic walkability buffer descriptor.
 *
 * @param id - Resource id.
 * @param bytes - Size in bytes.
 * @returns The descriptor.
 */
function walkabilityBuffer(id: string, bytes: number): BufferDescriptor {
  return {
    kind: "buffer",
    id,
    class: "walkability",
    sourceUrl: `synthetic/${id}`,
    version: 1,
    bytes,
    size: bytes,
    usage: 0,
  };
}

describe("walkability resource class", () => {
  it("has a default budget of 128 MiB", () => {
    expect(DEFAULT_VRAM_BUDGET_MB.walkability).toBe(128);
  });

  it("accounts for a walkability buffer in its own class and accepts up to 128 MiB", () => {
    const registry = createRegistry({ logger: createSilentLogger(), onEvict: () => undefined });
    expect(registry.register(walkabilityBuffer("walk/full", 128 * MIB))).toBe(true);
    expect(registry.bytesByClass().walkability).toBe(128 * MIB);
    expect(registry.bytesByClass().imagery).toBe(0);
  });

  it("rejects a walkability buffer above 128 MiB", () => {
    const registry = createRegistry({ logger: createSilentLogger(), onEvict: () => undefined });
    expect(registry.register(walkabilityBuffer("walk/over", 128 * MIB + 1))).toBe(false);
    expect(registry.bytesByClass().walkability).toBe(0);
  });

  it("evicts the least recently used walkability buffer when a later frame needs the room", () => {
    const evicted: string[] = [];
    const registry = createRegistry({ logger: createSilentLogger(), onEvict: (d) => evicted.push(d.id) });
    expect(registry.register(walkabilityBuffer("walk/a", 100 * MIB))).toBe(true);
    registry.beginFrame();
    expect(registry.register(walkabilityBuffer("walk/b", 100 * MIB))).toBe(true);
    expect(evicted).toEqual(["walk/a"]);
  });

  it("evicts the least recently touched buffer, not the oldest registered one", () => {
    const evicted: string[] = [];
    const registry = createRegistry({ logger: createSilentLogger(), onEvict: (d) => evicted.push(d.id) });
    for (const id of ["walk/a", "walk/b", "walk/c"]) {
      expect(registry.register(walkabilityBuffer(id, 40 * MIB))).toBe(true);
    }
    registry.beginFrame();
    registry.touch("walk/a");
    registry.beginFrame();
    expect(registry.register(walkabilityBuffer("walk/d", 40 * MIB))).toBe(true);
    expect(evicted).toEqual(["walk/b"]);
  });
});
