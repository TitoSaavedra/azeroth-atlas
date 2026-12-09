import type { Budgets } from '../core/budgets.js';
import type { ResourceClass, UploadDrainResult, UploadJob, UploadQueue } from '../core/resources.js';

/**
 * Creates the upload queue (map-renderer F2 and F3). Jobs run in FIFO order. The byte budget decides whether a write may
 * run (`UploadByteBudget.tryCharge`), and the CPU budget decides whether the next job may start
 * (`CpuBudget.canStartItem`). Both budgets let the first job of a frame through, so a single large write can never stall
 * the queue.
 *
 * @param onJobError - Called when a job throws. The job is dropped so the queue keeps moving.
 * @returns An empty queue.
 */
export function createUploadQueue(onJobError: (job: UploadJob, error: unknown) => void): UploadQueue {
  let jobs: UploadJob[] = [];

  return {
    enqueue(job: UploadJob): void {
      jobs.push(job);
    },
    drain(budgets: Pick<Budgets, 'upload' | 'cpu'>): UploadDrainResult {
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
 * Runs jobs from the front of the queue while the budgets allow. A job that does not fit stops the run; the jobs that
 * ran are removed by the caller, the rest stay queued.
 *
 * @param queue - Jobs in FIFO order. Not modified.
 * @param budgets - Frame byte and CPU budgets.
 * @param onJobError - Receives a job that threw; the job still counts as run so it is dropped.
 * @returns How many jobs ran, the bytes they wrote and how many jobs remain in `queue`.
 */
function drainJobs(
  queue: readonly UploadJob[],
  budgets: Pick<Budgets, 'upload' | 'cpu'>,
  onJobError: (job: UploadJob, error: unknown) => void,
): UploadDrainResult {
  let ran = 0;
  let bytes = 0;
  while (ran < queue.length) {
    const job = queue[ran];
    if (job === undefined || !budgets.cpu.canStartItem() || !budgets.upload.tryCharge(job.bytes)) {
      break;
    }
    budgets.cpu.markItemStarted();
    try {
      job.run();
      bytes += job.bytes;
    } catch (error: unknown) {
      onJobError(job, error);
    }
    ran += 1;
  }
  return { ran, bytes, pending: queue.length - ran };
}
