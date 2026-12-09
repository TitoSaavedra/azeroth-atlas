/**
 * Upload queue shared by every layer (map-renderer F2 and F3). Each frame, {@link UploadQueue.drain} runs jobs while
 * the byte and CPU budgets allow, using O(1) head-index queues.
 *
 * Small (`<= 64 KiB`) `instance-buffer` writes are prioritized ahead of texture/large uploads and coalesced when
 * duplicate pending writes target the same `(buffer, offset, byteLength)`, preventing camera/uniform updates from
 * stalling behind tile upload bursts.
 *
 * The first job of a frame always runs, even when it exceeds the byte budget or the CPU budget was already spent by
 * earlier work. Without that rule one large write could stall the queue forever.
 */

import type { Budgets } from "../core/budgets.js";
import type { ResourceClass, UploadDrainResult, UploadJob, UploadQueue } from "../core/resources.js";

/** Maximum byte size for an `instance-buffer` write to enter the priority lane (64 KiB). */
export const PRIORITY_INSTANCE_MAX_BYTES = 64 * 1024;

/** Minimum consumed prefix before compacting a queue's backing array in amortized O(1). */
const COMPACT_THRESHOLD = 64;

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
 * Creates an empty upload queue with a high-priority coalescing lane for small `instance-buffer` writes and an O(1)
 * head-index normal lane for all other uploads.
 *
 * @param onJobError - Called when a job throws. The job is dropped so the queue keeps moving.
 * @returns The queue.
 */
export function createUploadQueue(onJobError: (job: UploadJob, error: unknown) => void): UploadQueue {
  let priorityJobs: (UploadJob | undefined)[] = [];
  let priorityKeys: (string | undefined)[] = [];
  let priorityHead = 0;
  const priorityIndex = new Map<string, number>();

  let normalJobs: (UploadJob | undefined)[] = [];
  let normalHead = 0;

  const bufferIds = new WeakMap<object, number>();
  let nextBufferId = 1;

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
   * Compacts the normal backing array once half of it has been consumed.
   */
  const maybeCompactNormal = (): void => {
    if (normalHead === normalJobs.length) {
      normalJobs.length = 0;
      normalHead = 0;
      return;
    }
    if (normalHead >= COMPACT_THRESHOLD && normalHead * 2 >= normalJobs.length) {
      normalJobs = normalJobs.slice(normalHead);
      normalHead = 0;
    }
  };

  /**
   * Peeks the next job to run without removing it, preferring the priority lane.
   *
   * @returns The next job and whether it comes from the priority lane, or `undefined` when both lanes are empty.
   */
  const peekNext = (): { readonly job: UploadJob; readonly isPriority: boolean } | undefined => {
    if (priorityHead < priorityJobs.length) {
      const job = priorityJobs[priorityHead];
      if (job !== undefined) {
        return { job, isPriority: true };
      }
    }
    if (normalHead < normalJobs.length) {
      const job = normalJobs[normalHead];
      if (job !== undefined) {
        return { job, isPriority: false };
      }
    }
    return undefined;
  };

  /**
   * Pops the front job of the selected lane in O(1) amortized time.
   *
   * @param isPriority - `true` to pop from the priority lane, `false` for the normal lane.
   */
  const popNext = (isPriority: boolean): void => {
    if (isPriority) {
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
    normalJobs[normalHead] = undefined;
    normalHead += 1;
    maybeCompactNormal();
  };

  /**
   * Returns the total number of waiting jobs across both lanes.
   *
   * @returns Pending job count.
   */
  const pendingCount = (): number => priorityJobs.length - priorityHead + (normalJobs.length - normalHead);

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
      normalJobs.push(job);
    },

    drain(budgets: Pick<Budgets, "upload" | "cpu">): UploadDrainResult {
      let ran = 0;
      let bytes = 0;
      for (;;) {
        const next = peekNext();
        if (next === undefined || !budgets.cpu.canStartItem()) {
          break;
        }
        const { job, isPriority } = next;
        if (ran > 0 && !budgets.upload.canTake(job.bytes)) {
          break;
        }
        popNext(isPriority);
        budgets.upload.take(job.bytes);
        ran += 1;
        try {
          budgets.cpu.measure(() => {
            job.run();
          });
          bytes += job.bytes;
        } catch (error: unknown) {
          onJobError(job, error);
        }
      }
      return { ran, bytes, pending: pendingCount() };
    },

    cancel(predicate: (job: UploadJob) => boolean): number {
      const before = pendingCount();
      if (priorityHead < priorityJobs.length) {
        const keptJobs: (UploadJob | undefined)[] = [];
        const keptKeys: (string | undefined)[] = [];
        priorityIndex.clear();
        for (let i = priorityHead; i < priorityJobs.length; i += 1) {
          const job = priorityJobs[i];
          const key = priorityKeys[i];
          if (job !== undefined && !predicate(job)) {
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
      if (normalHead < normalJobs.length) {
        const keptNormal: (UploadJob | undefined)[] = [];
        for (let i = normalHead; i < normalJobs.length; i += 1) {
          const job = normalJobs[i];
          if (job !== undefined && !predicate(job)) {
            keptNormal.push(job);
          }
        }
        normalJobs = keptNormal;
        normalHead = 0;
      }
      return before - pendingCount();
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
      for (let i = normalHead; i < normalJobs.length; i += 1) {
        const job = normalJobs[i];
        if (job !== undefined) {
          counts[job.class] = (counts[job.class] ?? 0) + 1;
        }
      }
      return counts;
    },

    clear(): void {
      priorityJobs.length = 0;
      priorityKeys.length = 0;
      priorityHead = 0;
      priorityIndex.clear();
      normalJobs.length = 0;
      normalHead = 0;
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
