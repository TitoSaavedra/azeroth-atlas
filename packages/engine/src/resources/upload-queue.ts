/**
 * FIFO upload queue shared by every layer (map-renderer F2 and F3). Each frame, {@link UploadQueue.drain} runs jobs from
 * the front while the byte and CPU budgets allow.
 *
 * The first job of a frame always runs, even when it exceeds the byte budget or the CPU budget was already spent by
 * earlier work. Without that rule one large write could stall the queue forever.
 */

import type { Budgets } from "../core/budgets.js";
import type { ResourceClass, UploadDrainResult, UploadJob, UploadQueue } from "../core/resources.js";

/**
 * Creates an empty upload queue.
 *
 * @param onJobError - Called when a job throws. The job is dropped so the queue keeps moving.
 * @returns The queue.
 */
export function createUploadQueue(onJobError: (job: UploadJob, error: unknown) => void): UploadQueue {
  let jobs: UploadJob[] = [];

  return {
    enqueue(job: UploadJob): void {
      jobs.push(job);
    },
    drain(budgets: Pick<Budgets, "upload" | "cpu">): UploadDrainResult {
      const result = drainJobs(jobs, budgets, onJobError);
      jobs = jobs.slice(result.ran);
      return result;
    },
    cancel(predicate: (job: UploadJob) => boolean): number {
      const before = jobs.length;
      jobs = jobs.filter((job) => !predicate(job));
      return before - jobs.length;
    },
    get pending(): number {
      return jobs.length;
    },
    pendingByClass(): Readonly<Partial<Record<ResourceClass, number>>> {
      const counts: Partial<Record<ResourceClass, number>> = {};
      for (const job of jobs) {
        counts[job.class] = (counts[job.class] ?? 0) + 1;
      }
      return counts;
    },
    clear(): void {
      jobs = [];
    },
  };
}

/**
 * Runs jobs from the front of the queue while the budgets allow. The run stops at the first job that does not fit, unless
 * it is the first job of this drain (the first job of the frame always runs). Jobs that ran are removed by the caller.
 * A job that throws still counts as run, so it is dropped.
 *
 * @param queue - Jobs in FIFO order. Not modified.
 * @param budgets - Frame byte and CPU budgets.
 * @param onJobError - Receives a job that threw.
 * @returns How many jobs ran, the bytes of the jobs that succeeded and how many jobs remain in `queue`.
 */
function drainJobs(
  queue: readonly UploadJob[],
  budgets: Pick<Budgets, "upload" | "cpu">,
  onJobError: (job: UploadJob, error: unknown) => void,
): UploadDrainResult {
  let ran = 0;
  let bytes = 0;
  while (ran < queue.length) {
    const job = queue[ran];
    if (job === undefined || !budgets.cpu.canStartItem()) {
      break;
    }
    if (ran > 0 && !budgets.upload.canTake(job.bytes)) {
      break;
    }
    budgets.upload.take(job.bytes);
    ran += 1;
    try {
      budgets.cpu.measure(() => job.run());
      bytes += job.bytes;
    } catch (error: unknown) {
      onJobError(job, error);
    }
  }
  return { ran, bytes, pending: queue.length - ran };
}
