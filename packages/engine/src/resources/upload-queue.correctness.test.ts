import { describe, expect, it } from "vitest";
import { CpuBudget } from "../budget/cpu-budget.js";
import { UploadByteBudget } from "../budget/upload-budget.js";
import type { ResourceClass, UploadJob } from "../core/resources.js";
import { createUploadQueue, PRIORITY_INSTANCE_MAX_BYTES, type CoalescableUploadJob } from "./upload-queue.js";

/**
 * Creates a pair of fresh budgets with configurable upload byte and CPU millisecond limits.
 *
 * @param uploadBytesPerFrame - Byte limit per frame.
 * @param cpuMsPerFrame - CPU millisecond limit per frame.
 * @param now - Optional monotonic clock for CPU budget checks.
 * @returns Initialized upload and CPU budgets for one frame.
 */
function createBudgets(
  uploadBytesPerFrame = 1024 * 1024 * 1024,
  cpuMsPerFrame = 1000,
  now: () => number = () => 0,
): { readonly upload: UploadByteBudget; readonly cpu: CpuBudget } {
  const upload = new UploadByteBudget({
    uploadBytesPerFrame,
    maxWriteBytes: Math.min(uploadBytesPerFrame, 256 * 1024),
  });
  const cpu = new CpuBudget({ budgets: { cpuMsPerFrame }, now });
  upload.beginFrame();
  cpu.beginFrame();
  return { upload, cpu };
}

/**
 * Builds a minimal {@link UploadJob} for upload queue tests.
 *
 * @param id - Resource identifier.
 * @param resourceClass - Resource class.
 * @param bytes - Byte size of the write.
 * @param run - Upload callback.
 * @param onCancel - Optional cancellation cleanup callback.
 * @returns An upload job.
 */
function makeJob(
  id: string,
  resourceClass: ResourceClass,
  bytes: number,
  run: UploadJob["run"],
  onCancel?: () => void,
): UploadJob {
  if (onCancel === undefined) {
    return { id, class: resourceClass, bytes, run };
  }
  return { id, class: resourceClass, bytes, run, onCancel };
}

describe("UploadQueue correctness: priority tiers, no-op budget exemption, and onCancel", () => {
  it("drains small instance-buffer first, then Tier 1, then Tier 2 (dem), then Tier 3", () => {
    const queue = createUploadQueue(() => undefined);
    const order: string[] = [];
    const push = (id: string, cls: ResourceClass, bytes = 128 * 1024): void => {
      queue.enqueue(
        makeJob(id, cls, bytes, () => {
          order.push(id);
        }),
      );
    };

    // Enqueue in reverse priority order to prove tier sorting overrides arrival order across tiers.
    push("bldg-tex-1", "building-texture");
    push("near-mesh-1", "near-mesh");
    push("foliage-1", "foliage-page");
    push("large-inst-1", "instance-buffer", PRIORITY_INSTANCE_MAX_BYTES + 16);
    push("dem-1", "dem");
    push("dem-2", "dem");
    push("imagery-1", "imagery");
    push("glyph-1", "glyph-atlas");
    push("icon-1", "icon-atlas");
    push("id-buf-1", "id-buffer");
    push("small-inst-1", "instance-buffer", 256);

    expect(queue.pending).toBe(11);
    expect(queue.pendingByClass()).toEqual({
      "building-texture": 1,
      "near-mesh": 1,
      "foliage-page": 1,
      "instance-buffer": 2,
      dem: 2,
      imagery: 1,
      "glyph-atlas": 1,
      "icon-atlas": 1,
      "id-buffer": 1,
    });

    const result = queue.drain(createBudgets());
    expect(result.ran).toBe(11);
    expect(result.pending).toBe(0);
    expect(order).toEqual([
      "small-inst-1",
      "imagery-1",
      "glyph-1",
      "icon-1",
      "id-buf-1",
      "dem-1",
      "dem-2",
      "bldg-tex-1",
      "near-mesh-1",
      "foliage-1",
      "large-inst-1",
    ]);
  });

  it("drains a walkability job in the building-texture tier, after imagery and dem", () => {
    const queue = createUploadQueue(() => undefined);
    const order: string[] = [];
    const push = (id: string, cls: ResourceClass): void => {
      queue.enqueue(
        makeJob(id, cls, 128 * 1024, () => {
          order.push(id);
        }),
      );
    };

    push("walk-1", "walkability");
    push("bldg-tex-1", "building-texture");
    push("walk-2", "walkability");
    push("dem-1", "dem");
    push("imagery-1", "imagery");

    expect(queue.pendingByClass()).toEqual({ walkability: 2, "building-texture": 1, dem: 1, imagery: 1 });
    queue.drain(createBudgets());
    expect(order).toEqual(["imagery-1", "dem-1", "walk-1", "bldg-tex-1", "walk-2"]);
  });

  it("preserves FIFO order within each tier and prevents building-texture bursts from starving imagery or dem", () => {
    const queue = createUploadQueue(() => undefined);
    const order: string[] = [];

    for (let i = 0; i < 20; i += 1) {
      queue.enqueue(
        makeJob(`bldg/${String(i)}`, "building-texture", 256 * 1024, () => {
          order.push(`bldg/${String(i)}`);
        }),
      );
    }
    queue.enqueue(
      makeJob("dem/0", "dem", 256 * 1024, () => {
        order.push("dem/0");
      }),
    );
    queue.enqueue(
      makeJob("imagery/0", "imagery", 256 * 1024, () => {
        order.push("imagery/0");
      }),
    );
    queue.enqueue(
      makeJob("imagery/1", "imagery", 256 * 1024, () => {
        order.push("imagery/1");
      }),
    );

    // Budget allows 2 uploads per frame (512 KiB).
    const frame1 = queue.drain(createBudgets(512 * 1024));
    expect(frame1.ran).toBe(2);
    expect(order).toEqual(["imagery/0", "imagery/1"]);

    const frame2 = queue.drain(createBudgets(512 * 1024));
    expect(frame2.ran).toBe(2);
    expect(order).toEqual(["imagery/0", "imagery/1", "dem/0", "bldg/0"]);
  });

  it("does not charge upload budget or increment ran/bytes when job.run() returns false", () => {
    const queue = createUploadQueue(() => undefined);
    const ranIds: string[] = [];

    // 3 stale no-op jobs (each claiming 1 MiB) followed by 2 real uploads (256 KiB each).
    for (let i = 0; i < 3; i += 1) {
      queue.enqueue(
        makeJob(`stale/${String(i)}`, "imagery", 1024 * 1024, () => {
          ranIds.push(`stale/${String(i)}`);
          return false;
        }),
      );
    }
    queue.enqueue(
      makeJob("real/0", "imagery", 256 * 1024, () => {
        ranIds.push("real/0");
        return true;
      }),
    );
    queue.enqueue(
      makeJob("real/1", "imagery", 256 * 1024, () => {
        ranIds.push("real/1");
      }),
    );
    queue.enqueue(
      makeJob("real/2", "imagery", 256 * 1024, () => {
        ranIds.push("real/2");
      }),
    );

    const budgets = createBudgets(512 * 1024);
    const result = queue.drain(budgets);

    // All 3 stale no-ops ran for free, and both 256 KiB real uploads fit inside the 512 KiB budget.
    expect(ranIds).toEqual(["stale/0", "stale/1", "stale/2", "real/0", "real/1"]);
    expect(result.ran).toBe(2);
    expect(result.bytes).toBe(512 * 1024);
    expect(result.pending).toBe(1);
    expect(budgets.upload.remainingBytes).toBe(0);
  });

  it("allows the first real upload exceeding byte budget after skipped no-ops, while respecting CPU budget", () => {
    const queue = createUploadQueue(() => undefined);
    const ranIds: string[] = [];

    queue.enqueue(
      makeJob("stale/big", "imagery", 512 * 1024, () => {
        ranIds.push("stale/big");
        return false;
      }),
    );
    // Larger than the 256 KiB frame budget; must still run because ran === 0.
    queue.enqueue(
      makeJob("oversize/real", "imagery", 512 * 1024, () => {
        ranIds.push("oversize/real");
      }),
    );
    queue.enqueue(
      makeJob("after/oversize", "imagery", 128 * 1024, () => {
        ranIds.push("after/oversize");
      }),
    );

    const result = queue.drain(createBudgets(256 * 1024));
    expect(ranIds).toEqual(["stale/big", "oversize/real"]);
    expect(result.ran).toBe(1);
    expect(result.bytes).toBe(512 * 1024);
    expect(result.pending).toBe(1);

    // Verify CPU budget stops draining even between skipped no-ops.
    const cpuQueue = createUploadQueue(() => undefined);
    let clockMs = 0;
    const cpuIds: string[] = [];
    cpuQueue.enqueue(
      makeJob("cpu/stale-1", "imagery", 256 * 1024, () => {
        cpuIds.push("cpu/stale-1");
        clockMs += 10;
        return false;
      }),
    );
    cpuQueue.enqueue(
      makeJob("cpu/stale-2", "imagery", 256 * 1024, () => {
        cpuIds.push("cpu/stale-2");
        return false;
      }),
    );

    const cpuResult = cpuQueue.drain(createBudgets(1024 * 1024, 5, () => clockMs));
    expect(cpuIds).toEqual(["cpu/stale-1"]);
    expect(cpuResult.ran).toBe(0);
    expect(cpuResult.pending).toBe(1);
  });

  it("invokes onCancel on cancel() and clear() across all lanes and forwards onCancel errors to onJobError", () => {
    const errors: string[] = [];
    const queue = createUploadQueue((job) => {
      errors.push(job.id);
    });
    const cancelled: string[] = [];

    const add = (id: string, cls: ResourceClass, bytes: number, shouldThrow = false): void => {
      queue.enqueue(
        makeJob(
          id,
          cls,
          bytes,
          () => undefined,
          () => {
            cancelled.push(id);
            if (shouldThrow) {
              throw new Error(`cancel boom ${id}`);
            }
          },
        ),
      );
    };

    add("prio/drop", "instance-buffer", 128, true);
    add("prio/keep", "instance-buffer", 256);
    add("t1/drop", "imagery", 128 * 1024);
    add("t1/keep", "imagery", 128 * 1024);
    add("t2/drop", "dem", 128 * 1024);
    add("t3/drop", "building-texture", 128 * 1024, true);
    add("t3/keep", "near-mesh", 128 * 1024);

    const removedCount = queue.cancel((job) => job.id.endsWith("/drop"));
    expect(removedCount).toBe(4);
    expect(cancelled).toEqual(["prio/drop", "t1/drop", "t2/drop", "t3/drop"]);
    expect(errors).toEqual(["prio/drop", "t3/drop"]);
    expect(queue.pending).toBe(3);
    expect(queue.pendingByClass()).toEqual({
      "instance-buffer": 1,
      imagery: 1,
      "near-mesh": 1,
    });

    queue.clear();
    expect(queue.pending).toBe(0);
    expect(queue.pendingByClass()).toEqual({});
    expect(cancelled).toEqual(["prio/drop", "t1/drop", "t2/drop", "t3/drop", "prio/keep", "t1/keep", "t3/keep"]);
  });

  it("compacts all tiers in O(1) amortized time while preserving FIFO order and coalescing", () => {
    const queue = createUploadQueue(() => undefined);
    const executed: string[] = [];

    for (let i = 0; i < 80; i += 1) {
      queue.enqueue(
        makeJob(`img/${String(i)}`, "imagery", 128 * 1024, () => {
          executed.push(`img/${String(i)}`);
        }),
      );
      queue.enqueue(
        makeJob(`dem/${String(i)}`, "dem", 128 * 1024, () => {
          executed.push(`dem/${String(i)}`);
        }),
      );
      queue.enqueue(
        makeJob(`bldg/${String(i)}`, "building-texture", 128 * 1024, () => {
          executed.push(`bldg/${String(i)}`);
        }),
      );
    }

    // Coalescable priority job still coalesces cleanly alongside tiered normal queues.
    const buf = { label: "u" };
    const pushPrio = (label: string): void => {
      const job: CoalescableUploadJob = {
        id: "u",
        class: "instance-buffer",
        bytes: 64,
        buffer: buf,
        offset: 0,
        byteLength: 64,
        run: () => {
          executed.push(label);
        },
      };
      queue.enqueue(job);
    };
    pushPrio("prio-old");
    pushPrio("prio-new");

    expect(queue.pending).toBe(241);
    expect(queue.pendingByClass()).toEqual({
      "instance-buffer": 1,
      imagery: 80,
      dem: 80,
      "building-texture": 80,
    });

    // Drain 10 jobs per frame (1.25 MiB) to exercise head-index compaction past COMPACT_THRESHOLD (64) in every tier.
    while (queue.pending > 0) {
      queue.drain(createBudgets(10 * 128 * 1024));
    }

    expect(executed).toHaveLength(241);
    expect(executed[0]).toBe("prio-new");
    expect(executed[1]).toBe("img/0");
    expect(executed[80]).toBe("img/79");
    expect(executed[81]).toBe("dem/0");
    expect(executed[160]).toBe("dem/79");
    expect(executed[161]).toBe("bldg/0");
    expect(executed[240]).toBe("bldg/79");
  });
});
