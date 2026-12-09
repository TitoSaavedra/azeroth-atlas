/**
 * Cancellation token: a one-way flag that a request, or a worker job it started, checks before it uses its result.
 *
 * This is the engine's replacement for `AbortController`, so that the budget modules need no DOM or global types.
 *
 * This module is pure.
 */

/** A one-way cancellation flag with listeners. */
export class CancellationToken {
  /** `true` after {@link CancellationToken.cancel}. */
  private cancelled = false;
  /** Listeners called once when the token is cancelled. */
  private readonly listeners: Array<() => void> = [];

  /**
   * Tells whether the token was cancelled.
   *
   * @returns `true` after the first call to {@link CancellationToken.cancel}.
   */
  isCancelled(): boolean {
    return this.cancelled;
  }

  /**
   * Cancels the token and calls every listener once. Later calls do nothing.
   */
  cancel(): void {
    if (this.cancelled) {
      return;
    }
    this.cancelled = true;
    for (const listener of this.listeners.splice(0)) {
      listener();
    }
  }

  /**
   * Registers a listener called when the token is cancelled. A listener added after cancellation runs immediately.
   *
   * @param listener - Function called once on cancellation.
   */
  onCancel(listener: () => void): void {
    if (this.cancelled) {
      listener();
      return;
    }
    this.listeners.push(listener);
  }
}
