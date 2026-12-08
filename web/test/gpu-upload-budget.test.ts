import { describe, expect, it } from "vitest";
import {
  admitUpload,
  createGpuUploadBudget,
  DEFAULT_GPU_UPLOAD_BYTES_PER_FRAME,
  drainUploadQueue,
  GPU_UPLOAD_GATE_MIN_BYTES,
  mippedRgbaBytes,
} from "../src/map/gpu-upload-budget";

const MIB = 1024 * 1024;

describe("createGpuUploadBudget", () => {
  it("grants uploads until the frame's byte allowance is spent", () => {
    const budget = createGpuUploadBudget(2 * MIB);
    expect(budget.request(MIB)).toBe(true);
    expect(budget.request(MIB)).toBe(true);
    expect(budget.request(1)).toBe(false);
    expect(budget.bytesGranted).toBe(2 * MIB);
    expect(budget.uploadsGranted).toBe(2);
  });

  it("always grants the first upload of a frame, even when it is larger than the whole allowance", () => {
    const budget = createGpuUploadBudget(2 * MIB);
    expect(budget.request(64 * MIB)).toBe(true);
    expect(budget.request(1)).toBe(false);
    expect(budget.uploadsGranted).toBe(1);
  });

  it("starts a fresh allowance on the next frame", () => {
    const budget = createGpuUploadBudget(2 * MIB);
    expect(budget.request(2 * MIB)).toBe(true);
    expect(budget.request(1)).toBe(false);
    budget.beginFrame();
    expect(budget.bytesGranted).toBe(0);
    expect(budget.uploadsGranted).toBe(0);
    expect(budget.request(MIB)).toBe(true);
    expect(budget.request(MIB)).toBe(true);
    expect(budget.request(1)).toBe(false);
  });

  it("treats a negative allowance or size as zero, so only the first upload of a frame is granted", () => {
    const budget = createGpuUploadBudget(-5);
    expect(budget.bytesPerFrame).toBe(0);
    expect(budget.request(-10)).toBe(true);
    expect(budget.bytesGranted).toBe(0);
    expect(budget.request(1)).toBe(false);
  });

  it("defaults to the documented 2 MiB per frame", () => {
    expect(DEFAULT_GPU_UPLOAD_BYTES_PER_FRAME).toBe(2 * MIB);
    expect(createGpuUploadBudget().bytesPerFrame).toBe(2 * MIB);
  });
});

describe("admitUpload", () => {
  it("passes uploads of up to 64 KiB without counting them against the allowance", () => {
    const budget = createGpuUploadBudget(MIB);
    expect(admitUpload(budget, GPU_UPLOAD_GATE_MIN_BYTES)).toBe(true);
    expect(admitUpload(budget, 1024)).toBe(true);
    expect(budget.uploadsGranted).toBe(0);
  });

  it("asks the budget for uploads larger than 64 KiB", () => {
    const budget = createGpuUploadBudget(MIB);
    expect(admitUpload(budget, GPU_UPLOAD_GATE_MIN_BYTES + 1)).toBe(true);
    expect(budget.uploadsGranted).toBe(1);
    expect(admitUpload(budget, MIB)).toBe(false);
  });
});

describe("drainUploadQueue", () => {
  it("uploads queued items in order and stops at the frame's allowance, resuming in the next frame", () => {
    const budget = createGpuUploadBudget(2 * MIB);
    const queue = ["a", "b", "c"];
    const uploaded: string[] = [];
    const bytesOf = (): number => mippedRgbaBytes(512, 512);
    const run = (item: string): void => {
      uploaded.push(item);
    };

    // One 512 x 512 mipmapped texture is about 1.33 MiB, so the second one does not fit in the same frame.
    expect(drainUploadQueue(queue, budget, bytesOf, run)).toBe(true);
    expect(uploaded).toEqual(["a"]);
    expect(queue).toEqual(["b", "c"]);

    budget.beginFrame();
    expect(drainUploadQueue(queue, budget, bytesOf, run)).toBe(true);
    expect(uploaded).toEqual(["a", "b"]);

    budget.beginFrame();
    expect(drainUploadQueue(queue, budget, bytesOf, run)).toBe(false);
    expect(uploaded).toEqual(["a", "b", "c"]);
    expect(queue).toEqual([]);
  });

  it("drains a short queue completely within one frame", () => {
    const budget = createGpuUploadBudget(2 * MIB);
    const queue = [1, 2, 3];
    const uploaded: number[] = [];
    expect(
      drainUploadQueue(
        queue,
        budget,
        () => 1024,
        (item) => uploaded.push(item),
      ),
    ).toBe(false);
    expect(uploaded).toEqual([1, 2, 3]);
  });
});

describe("mippedRgbaBytes", () => {
  it("counts the full mip chain of an RGBA8 texture, about one third above the base level", () => {
    expect(mippedRgbaBytes(4, 4)).toBe(86);
    expect(mippedRgbaBytes(512, 512)).toBe(1398102);
  });
});
