/**
 * Request scheduler: keyed requests served by priority, with cancellation and staleness.
 *
 * Each frame the owner calls {@link RequestScheduler.beginFrame}, then {@link RequestScheduler.request} for every item it
 * still needs (for example the tiles in view), then {@link RequestScheduler.endFrame}. `endFrame` cancels every pending
 * request that was not renewed in the frame: the item left the view. A request in flight keeps its token; when it is
 * cancelled, its result is discarded on arrival.
 *
 * Heap entries are removed lazily: a cancelled or re-prioritised entry stays in the heap and is skipped when popped,
 * because only the entry stored in the record is current.
 *
 * This module is pure.
 */

import { CancellationToken } from "./cancellation.js";
import { PriorityQueue, type QueueEntry } from "./priority-queue.js";

/** A request that the scheduler serves. */
export interface ScheduledRequest<K, P> {
  /** Key of the request, for example a tile key. */
  readonly key: K;
  /** Payload given by the owner. */
  readonly payload: P;
  /** Priority at the time of serving. Smaller is served first. */
  readonly priority: number;
  /** Token the job checks before it publishes its result. */
  readonly token: CancellationToken;
}

/** Internal record of a pending or in-flight request. */
interface RequestRecord<K, P> {
  /** Key of the request. */
  readonly key: K;
  /** Payload. */
  payload: P;
  /** Current priority. */
  priority: number;
  /** Cancellation token. */
  readonly token: CancellationToken;
  /** Frame generation in which the request was last renewed. */
  generation: number;
  /** Heap entry that currently represents this request, `undefined` while in flight. */
  heapEntry: QueueEntry<RequestRecord<K, P>> | undefined;
}

/**
 * Keyed priority scheduler with per-frame renewal and staleness.
 */
export class RequestScheduler<K, P> {
  /** Pending and in-flight records by key. */
  private readonly records = new Map<K, RequestRecord<K, P>>();
  /** Priority queue of pending records. */
  private readonly queue = new PriorityQueue<RequestRecord<K, P>>();
  /** Current frame generation. */
  private generation = 0;

  /**
   * Starts a frame. Requests renewed after this call belong to the new generation.
   */
  beginFrame(): void {
    this.generation += 1;
  }

  /**
   * Requests an item, or renews and re-prioritises an existing request for the key. A request for a key whose token was
   * cancelled starts a new request.
   *
   * @param key - Key of the item.
   * @param priority - Priority; smaller is served first. Must be finite.
   * @param payload - Payload handed to the job when it is served.
   * @returns The token of the request. It is cancelled if the request goes stale or is cancelled.
   * @throws {RangeError} When the priority is not finite.
   */
  request(key: K, priority: number, payload: P): CancellationToken {
    if (!Number.isFinite(priority)) {
      throw new RangeError(`request priority must be finite, got ${priority}`);
    }
    const existing = this.records.get(key);
    if (existing !== undefined && !existing.token.isCancelled()) {
      existing.generation = this.generation;
      existing.payload = payload;
      if (existing.heapEntry !== undefined && priority !== existing.priority) {
        existing.heapEntry = this.queue.push(existing, priority);
      }
      existing.priority = priority;
      return existing.token;
    }
    const record: RequestRecord<K, P> = {
      key,
      payload,
      priority,
      token: new CancellationToken(),
      generation: this.generation,
      heapEntry: undefined,
    };
    record.heapEntry = this.queue.push(record, priority);
    this.records.set(key, record);
    return record.token;
  }

  /**
   * Ends a frame. Every request, pending or in flight, that was not renewed in the frame is cancelled and removed.
   *
   * @returns The keys of the cancelled requests.
   */
  endFrame(): K[] {
    const stale: K[] = [];
    for (const record of this.records.values()) {
      if (record.generation < this.generation) {
        stale.push(record.key);
      }
    }
    for (const key of stale) {
      this.cancel(key);
    }
    return stale;
  }

  /**
   * Cancels the request of a key, pending or in flight. Unknown keys are ignored.
   *
   * @param key - Key of the request.
   * @returns `true` when a request existed and was cancelled.
   */
  cancel(key: K): boolean {
    const record = this.records.get(key);
    if (record === undefined) {
      return false;
    }
    record.heapEntry = undefined;
    this.records.delete(key);
    record.token.cancel();
    return true;
  }

  /**
   * Takes the most urgent pending request. The request moves to the in-flight state until
   * {@link RequestScheduler.complete} is called for its key.
   *
   * @returns The request, or `undefined` when nothing is pending.
   */
  take(): ScheduledRequest<K, P> | undefined {
    for (let entry = this.queue.pop(); entry !== undefined; entry = this.queue.pop()) {
      const record = entry.item;
      if (record.heapEntry !== entry || record.token.isCancelled() || this.records.get(record.key) !== record) {
        continue;
      }
      record.heapEntry = undefined;
      return { key: record.key, payload: record.payload, priority: record.priority, token: record.token };
    }
    return undefined;
  }

  /**
   * Marks an in-flight request as finished and forgets it. Unknown keys are ignored.
   *
   * @param key - Key of the request.
   */
  complete(key: K): void {
    const record = this.records.get(key);
    if (record !== undefined && record.heapEntry === undefined && !record.token.isCancelled()) {
      this.records.delete(key);
    }
  }

  /**
   * Tells whether a request for a key is still wanted: it exists and its token is not cancelled.
   *
   * @param key - Key of the request.
   * @returns `true` when a worker result for the key should be used.
   */
  isWanted(key: K): boolean {
    const record = this.records.get(key);
    return record !== undefined && !record.token.isCancelled();
  }

  /**
   * Returns the number of pending requests (not yet taken).
   *
   * @returns The count.
   */
  pendingCount(): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.heapEntry !== undefined) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Returns the number of in-flight requests (taken, not yet completed).
   *
   * @returns The count.
   */
  inFlightCount(): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.heapEntry === undefined) {
        count += 1;
      }
    }
    return count;
  }
}
