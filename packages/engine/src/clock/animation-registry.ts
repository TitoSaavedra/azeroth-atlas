/**
 * Animation registry: each animation registers itself with an active flag. The registry answers whether any animation
 * is running, which is one of the reasons the frame loop keeps scheduling frames.
 *
 * This is not the frame loop. Scheduling with `requestAnimationFrame` belongs to the frame loop; this module only
 * records which animations are active.
 *
 * This module is pure.
 */

/** Registry of named animations and their active flags. */
export class AnimationRegistry {
  /** Active flag per animation id. */
  private readonly flags = new Map<string, boolean>();

  /**
   * Registers an animation, or updates its flag when it already exists.
   *
   * @param id - Unique animation id, for example `"water"` or `"pin-pulse"`.
   * @param active - Initial active flag. Defaults to `false`.
   * @throws {RangeError} When the id is empty.
   */
  register(id: string, active = false): void {
    if (id.length === 0) {
      throw new RangeError("animation id must not be empty");
    }
    this.flags.set(id, active);
  }

  /**
   * Sets the active flag of an animation. An unknown id is registered with that flag.
   *
   * @param id - Animation id.
   * @param active - `true` while the animation needs frames.
   * @throws {RangeError} When the id is empty.
   */
  setActive(id: string, active: boolean): void {
    this.register(id, active);
  }

  /**
   * Removes an animation from the registry. Unknown ids are ignored.
   *
   * @param id - Animation id.
   */
  unregister(id: string): void {
    this.flags.delete(id);
  }

  /**
   * Tells whether at least one registered animation is active.
   *
   * @returns `true` when any animation has its active flag set.
   */
  isAnimating(): boolean {
    for (const active of this.flags.values()) {
      if (active) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns the ids of the active animations, in registration order.
   *
   * @returns The active ids.
   */
  activeIds(): string[] {
    return [...this.flags.entries()].filter(([, active]) => active).map(([id]) => id);
  }

  /**
   * Returns the number of registered animations, active or not.
   *
   * @returns The count.
   */
  size(): number {
    return this.flags.size;
  }
}
