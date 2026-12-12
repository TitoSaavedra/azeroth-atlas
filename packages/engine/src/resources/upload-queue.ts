/**
 * Upload queue shared by every layer (map-renderer F2 and F3). Each frame, {@link UploadQueue.drain} runs jobs while
 * the byte and CPU budgets allow, using O(1) head-index queues.
 *
 * Small (`<= 64 KiB`) `instance-buffer` writes are prioritized ahead of texture/large uploads and coalesced when
 * duplicate pending writes target the same `(buffer, offset, byteLength)`, preventing camera/uniform updates from
 * stalling behind tile upload bursts. Remaining uploads are split into three FIFO priority tiers:
 * - Tier 1: `glyph-atlas`, `icon-atlas`, `imagery`, `id-buffer`
 * - Tier 2: `dem`
 * - Tier 3: `near-mesh`, `building-texture`, `walkability`, `foliage-page`, large `instance-buffer`
 *
 * The first real upload of a frame always runs, even when it exceeds the byte budget. Jobs whose `run()` returns
 * `false` are treated as stale/skipped no-ops and do not consume the frame's upload byte budget.
 */

import type { Budgets } from "../core/budgets.js";
import type { ResourceClass, UploadDrainResult, UploadJob, UploadQueue } from "../core/resources.js";

/** Maximum byte size for an `instance-buffer` write to enter the priority lane (64 KiB). */
export const PRIORITY_INSTANCE_MAX_BYTES = 64 * 1024;

/** Minimum consumed prefix before compacting a queue's backing array in amortized O(1). */
const COMPACT_THRESHOLD = 64;

/** Index of one of the three normal-lane priority tiers (`0` = highest, `2` = lowest). */
type NormalTier = 0 | 1 | 2;

/** Selected lane returned by internal peek logic. */
type LaneSelection = "priority" | NormalTier;

/** Single O(1) head-index FIFO queue backing one normal priority tier. */
interface FifoLane {
  /** Backing storage with consumed slots cleared to `undefined`. */
  jobs: (UploadJob | undefined)[];
  /** Index of the next job to pop. */
  head: number;
}

/**
 * Optional buffer target fields a job may attach for exact `(buffer, offset, byteLength)` coalescing.
 * Plain {@link UploadJob} instances without these fields coalesce by `(id, 0, bytes)`.
 */
export interface CoalescableUploadJob extends UploadJob {
  /** Target buffer object or identifier; defaults to `job.id`. */
  readonly buffer?: unknown;
  /** Byte offset within the target buffer; defaults to `0`. */
  readonly offset?: number;
  /** Byte length of the write; defaults to `job.bytes`. */
  readonly byteLength?: number;
}

/**
 * Creates an empty upload queue with a high-priority coalescing lane for small `instance-buffer` writes and three O(1)
 * head-index FIFO priority tiers for all other uploads.
 *
 * @param onJobError - Called when a job or its `onCancel` hook throws. The job is dropped so the queue keeps moving.
 * @returns The queue.
 */
export function createUploadQueue(onJobError: (job: UploadJob, error: unknown) => void): UploadQueue {
  let priorityJobs: (UploadJob | undefined)[] = [];
  let priorityKeys: (string | undefined)[] = [];
  let priorityHead = 0;
  const priorityIndex = new Map<string, number>();

  const normalTiers: readonly [FifoLane, FifoLane, FifoLane] = [
    { jobs: [], head: 0 },
    { jobs: [], head: 0 },
    { jobs: [], head: 0 },
  ];

  const bufferIds = new WeakMap<object, number>();
  let nextBufferId = 1;

  /**
   * Invokes a removed job's `onCancel` callback if present, forwarding any thrown error to `onJobError`.
   *
   * @param job - Removed job.
   */
  const notifyCancel = (job: UploadJob): void => {
    if (job.onCancel === undefined) {
      return;
    }
    try {
      job.onCancel();
    } catch (error: unknown) {
      onJobError(job, error);
    }
  };

  /**
   * Computes a stable coalescing key for a priority `instance-buffer` job from `(buffer, offset, byteLength)`.
   *
   * @param job - Priority job to key.
   * @returns Stable string key representing the target range.
   */
  const coalesceKey = (job: CoalescableUploadJob): string => {
    const target = job.buffer ?? job.id;
    let targetKey: string;
    if (typeof target === "object") {
      let id = bufferIds.get(target);
      if (id === undefined) {
        id = nextBufferId;
        nextBufferId += 1;
        bufferIds.set(target, id);
      }
      targetKey = `buf:${String(id)}`;
    } else if (typeof target === "string" || typeof target === "number" || typeof target === "boolean") {
      targetKey = `id:${String(target)}`;
    } else {
      targetKey = `id:${job.id}`;
    }
    const offset = job.offset ?? 0;
    const byteLength = job.byteLength ?? job.bytes;
    return `${targetKey}:${String(offset)}:${String(byteLength)}`;
  };

  /**
   * Compacts the priority backing array once half of it has been consumed, updating the coalesce index map.
   */
  const maybeCompactPriority = (): void => {
    if (priorityHead === priorityJobs.length) {
      priorityJobs.length = 0;
      priorityKeys.length = 0;
      priorityHead = 0;
      priorityIndex.clear();
      return;
    }
    if (priorityHead >= COMPACT_THRESHOLD && priorityHead * 2 >= priorityJobs.length) {
      const shift = priorityHead;
      priorityJobs = priorityJobs.slice(shift);
      priorityKeys = priorityKeys.slice(shift);
      priorityHead = 0;
      for (const [key, index] of priorityIndex) {
        priorityIndex.set(key, index - shift);
      }
    }
  };

  /**
   * Compacts one normal-tier backing array once half of it has been consumed.
   *
   * @param lane - The FIFO lane to compact.
   */
  const maybeCompactLane = (lane: FifoLane): void => {
    if (lane.head === lane.jobs.length) {
      lane.jobs.length = 0;
      lane.head = 0;
      return;
    }
    if (lane.head >= COMPACT_THRESHOLD && lane.head * 2 >= lane.jobs.length) {
      lane.jobs = lane.jobs.slice(lane.head);
      lane.head = 0;
    }
  };

  /**
   * Peeks the next job to run without removing it, preferring the priority lane and then normal tiers 1 through 3.
   *
   * @returns The next job and its source lane, or `undefined` when all lanes are empty.
   */
  const peekNext = (): { readonly job: UploadJob; readonly lane: LaneSelection } | undefined => {
    if (priorityHead < priorityJobs.length) {
      const job = priorityJobs[priorityHead];
      if (job !== undefined) {
        return { job, lane: "priority" };
      }
    }
    for (let tier = 0 as NormalTier; tier < normalTiers.length; tier = (tier + 1) as NormalTier) {
      const lane = normalTiers[tier];
      if (lane.head < lane.jobs.length) {
        const job = lane.jobs[lane.head];
        if (job !== undefined) {
          return { job, lane: tier };
        }
      }
    }
    return undefined;
  };

  /**
   * Pops the front job of the selected lane in O(1) amortized time.
   *
   * @param lane - `"priority"` for the priority lane, or the normal tier index (`0`, `1`, or `2`).
   */
  const popNext = (lane: LaneSelection): void => {
    if (lane === "priority") {
      const key = priorityKeys[priorityHead];
      if (key !== undefined) {
        priorityIndex.delete(key);
      }
      priorityJobs[priorityHead] = undefined;
      priorityKeys[priorityHead] = undefined;
      priorityHead += 1;
      maybeCompactPriority();
      return;
    }
    const target = normalTiers[lane];
    target.jobs[target.head] = undefined;
    target.head += 1;
    maybeCompactLane(target);
  };

  /**
   * Returns the total number of waiting jobs across the priority lane and all three normal tiers.
   *
   * @returns Pending job count.
   */
  const pendingCount = (): number => {
    let total = priorityJobs.length - priorityHead;
    for (const lane of normalTiers) {
      total += lane.jobs.length - lane.head;
    }
    return total;
  };

  return {
    enqueue(job: UploadJob): void {
      if (isPriorityInstanceWrite(job)) {
        const key = coalesceKey(job);
        const existingIndex = priorityIndex.get(key);
        if (existingIndex !== undefined && existingIndex >= priorityHead) {
          priorityJobs[existingIndex] = job;
          return;
        }
        const index = priorityJobs.length;
        priorityJobs.push(job);
        priorityKeys.push(key);
        priorityIndex.set(key, index);
        return;
      }
      normalTiers[normalTierFor(job.class)].jobs.push(job);
    },

    drain(budgets: Pick<Budgets, "upload" | "cpu">): UploadDrainResult {
      let ran = 0;
      let bytes = 0;
      for (;;) {
        const next = peekNext();
        if (next === undefined || !budgets.cpu.canStartItem()) {
          break;
        }
        const { job, lane } = next;
        if (ran > 0 && !budgets.upload.canTake(job.bytes)) {
          break;
        }
        popNext(lane);
        try {
          const didUpload = budgets.cpu.measure(() => job.run() !== false);
          if (didUpload) {
            budgets.upload.take(job.bytes);
            bytes += job.bytes;
            ran += 1;
          }
        } catch (error: unknown) {
          budgets.upload.take(job.bytes);
          ran += 1;
          onJobError(job, error);
        }
      }
      return { ran, bytes, pending: pendingCount() };
    },

    cancel(predicate: (job: UploadJob) => boolean): number {
      const removed: UploadJob[] = [];
      if (priorityHead < priorityJobs.length) {
        const keptJobs: (UploadJob | undefined)[] = [];
        const keptKeys: (string | undefined)[] = [];
        priorityIndex.clear();
        for (let i = priorityHead; i < priorityJobs.length; i += 1) {
          const job = priorityJobs[i];
          const key = priorityKeys[i];
          if (job === undefined) {
            continue;
          }
          if (predicate(job)) {
            removed.push(job);
          } else {
            const nextIdx = keptJobs.length;
            keptJobs.push(job);
            keptKeys.push(key);
            if (key !== undefined) {
              priorityIndex.set(key, nextIdx);
            }
          }
        }
        priorityJobs = keptJobs;
        priorityKeys = keptKeys;
        priorityHead = 0;
      }
      for (const lane of normalTiers) {
        if (lane.head < lane.jobs.length) {
          const keptNormal: (UploadJob | undefined)[] = [];
          for (let i = lane.head; i < lane.jobs.length; i += 1) {
            const job = lane.jobs[i];
            if (job === undefined) {
              continue;
            }
            if (predicate(job)) {
              removed.push(job);
            } else {
              keptNormal.push(job);
            }
          }
          lane.jobs = keptNormal;
          lane.head = 0;
        }
      }
      for (const job of removed) {
        notifyCancel(job);
      }
      return removed.length;
    },

    get pending(): number {
      return pendingCount();
    },

    pendingByClass(): Readonly<Partial<Record<ResourceClass, number>>> {
      const counts: Partial<Record<ResourceClass, number>> = {};
      for (let i = priorityHead; i < priorityJobs.length; i += 1) {
        const job = priorityJobs[i];
        if (job !== undefined) {
          counts[job.class] = (counts[job.class] ?? 0) + 1;
        }
      }
      for (const lane of normalTiers) {
        for (let i = lane.head; i < lane.jobs.length; i += 1) {
          const job = lane.jobs[i];
          if (job !== undefined) {
            counts[job.class] = (counts[job.class] ?? 0) + 1;
          }
        }
      }
      return counts;
    },

    clear(): void {
      const removed: UploadJob[] = [];
      for (let i = priorityHead; i < priorityJobs.length; i += 1) {
        const job = priorityJobs[i];
        if (job !== undefined) {
          removed.push(job);
        }
      }
      for (const lane of normalTiers) {
        for (let i = lane.head; i < lane.jobs.length; i += 1) {
          const job = lane.jobs[i];
          if (job !== undefined) {
            removed.push(job);
          }
        }
      }
      priorityJobs.length = 0;
      priorityKeys.length = 0;
      priorityHead = 0;
      priorityIndex.clear();
      for (const lane of normalTiers) {
        lane.jobs.length = 0;
        lane.head = 0;
      }
      for (const job of removed) {
        notifyCancel(job);
      }
    },
  };
}

/**
 * Tells whether an upload job qualifies for the priority small `instance-buffer` lane.
 *
 * @param job - Upload job to classify.
 * @returns `true` when the job is an `instance-buffer` write of at most {@link PRIORITY_INSTANCE_MAX_BYTES}.
 */
function isPriorityInstanceWrite(job: UploadJob): boolean {
  return job.class === "instance-buffer" && job.bytes <= PRIORITY_INSTANCE_MAX_BYTES;
}

/**
 * Maps a non-priority resource class to its normal-lane priority tier (`0` = highest, `2` = lowest).
 *
 * @param resourceClass - Resource class of the upload job.
 * @returns Normal tier index (`0`, `1`, or `2`).
 */
function normalTierFor(resourceClass: ResourceClass): NormalTier {
  switch (resourceClass) {
    case "glyph-atlas":
    case "icon-atlas":
    case "imagery":
    case "id-buffer":
      return 0;
    case "dem":
      return 1;
    case "near-mesh":
    case "building-texture":
    case "walkability":
    case "foliage-page":
    case "instance-buffer":
      return 2;
  }
}
