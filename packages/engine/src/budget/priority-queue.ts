/**
 * Binary min-heap priority queue. A smaller priority value is served first; equal priorities are served in insertion
 * order.
 *
 * This module is pure.
 */

/** An entry of the queue. */
export interface QueueEntry<T> {
  /** Stored item. */
  readonly item: T;
  /** Priority, smaller is served first. */
  readonly priority: number;
}

/** Internal heap node: an entry with its insertion sequence number. */
interface HeapNode<T> extends QueueEntry<T> {
  /** Insertion sequence, used to keep equal priorities in order. */
  readonly seq: number;
}

/**
 * Min-heap priority queue.
 */
export class PriorityQueue<T> {
  /** Heap array. */
  private readonly heap: HeapNode<T>[] = [];
  /** Next insertion sequence number. */
  private nextSeq = 0;

  /**
   * Adds an item.
   *
   * @param item - Item to store.
   * @param priority - Priority; smaller is served first. Must be a finite number.
   * @returns The entry that was stored, which can be passed to {@link PriorityQueue.remove}.
   * @throws {RangeError} When the priority is not finite.
   */
  push(item: T, priority: number): QueueEntry<T> {
    if (!Number.isFinite(priority)) {
      throw new RangeError(`priority must be finite, got ${priority}`);
    }
    const node: HeapNode<T> = { item, priority, seq: this.nextSeq++ };
    this.heap.push(node);
    this.siftUp(this.heap.length - 1);
    return node;
  }

  /**
   * Removes and returns the entry with the smallest priority. The returned object is the one stored by
   * {@link PriorityQueue.push}, so callers can compare entries by identity.
   *
   * @returns The entry, or `undefined` when the queue is empty.
   */
  pop(): QueueEntry<T> | undefined {
    const top = this.heap[0];
    if (top === undefined) {
      return undefined;
    }
    const last = this.heap.pop() as HeapNode<T>;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  /**
   * Returns the entry with the smallest priority without removing it.
   *
   * @returns The entry, or `undefined` when the queue is empty.
   */
  peek(): QueueEntry<T> | undefined {
    return this.heap[0];
  }

  /**
   * Removes a specific entry returned by {@link PriorityQueue.push}. The heap is rebuilt, so this is O(n); callers that
   * cancel often should use lazy deletion instead.
   *
   * @param entry - Entry returned by `push`.
   * @returns `true` when the entry was found and removed.
   */
  remove(entry: QueueEntry<T>): boolean {
    const index = this.heap.findIndex((node) => node === entry);
    if (index < 0) {
      return false;
    }
    const kept = this.heap.filter((_, i) => i !== index);
    this.heap.length = 0;
    for (const node of kept) {
      this.heap.push(node);
      this.siftUp(this.heap.length - 1);
    }
    return true;
  }

  /**
   * Returns the number of stored entries.
   *
   * @returns The size.
   */
  size(): number {
    return this.heap.length;
  }

  /**
   * Removes every entry.
   */
  clear(): void {
    this.heap.length = 0;
  }

  /**
   * Compares two heap nodes: lower priority first, then earlier insertion.
   *
   * @param a - First node.
   * @param b - Second node.
   * @returns `true` when `a` must be served before `b`.
   */
  private before(a: HeapNode<T>, b: HeapNode<T>): boolean {
    return a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq);
  }

  /**
   * Moves the node at an index up until its parent is served first.
   *
   * @param index - Index of the node to move.
   */
  private siftUp(index: number): void {
    let child = index;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      const childNode = this.heap[child] as HeapNode<T>;
      const parentNode = this.heap[parent] as HeapNode<T>;
      if (!this.before(childNode, parentNode)) {
        break;
      }
      this.heap[child] = parentNode;
      this.heap[parent] = childNode;
      child = parent;
    }
  }

  /**
   * Moves the node at an index down until both children are served after it.
   *
   * @param index - Index of the node to move.
   */
  private siftDown(index: number): void {
    let parent = index;
    for (;;) {
      const left = parent * 2 + 1;
      const right = left + 1;
      let best = parent;
      if (left < this.heap.length && this.before(this.heap[left] as HeapNode<T>, this.heap[best] as HeapNode<T>)) {
        best = left;
      }
      if (right < this.heap.length && this.before(this.heap[right] as HeapNode<T>, this.heap[best] as HeapNode<T>)) {
        best = right;
      }
      if (best === parent) {
        return;
      }
      const tmp = this.heap[parent] as HeapNode<T>;
      this.heap[parent] = this.heap[best] as HeapNode<T>;
      this.heap[best] = tmp;
      parent = best;
    }
  }
}
