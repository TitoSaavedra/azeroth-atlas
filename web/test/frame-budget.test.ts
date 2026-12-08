import { describe, expect, it } from "vitest";
import { createFrameBudget } from "../src/map/frame-budget";

/**
 * Build a clock whose time the test moves by hand.
 *
 * @returns The clock function and a setter for its current value in milliseconds.
 */
function fakeClock(): { now: () => number; set: (ms: number) => void } {
  let current = 0;
  return {
    now: () => current,
    set: (ms: number) => {
      current = ms;
    },
  };
}

describe("createFrameBudget", () => {
  it("always grants the first item of a frame, even when the budget is zero", () => {
    const clock = fakeClock();
    const budget = createFrameBudget(0, clock.now);
    expect(budget.canStart()).toBe(true);
    expect(budget.canStart()).toBe(false);
    expect(budget.started).toBe(1);
  });

  it("grants items until the elapsed time reaches the budget, then refuses until the next frame", () => {
    const clock = fakeClock();
    const frame1 = createFrameBudget(4, clock.now);

    expect(frame1.canStart()).toBe(true); // first item, at t = 0
    clock.set(3.9);
    expect(frame1.canStart()).toBe(true); // 3.9 ms spent: still under the budget
    clock.set(4);
    expect(frame1.canStart()).toBe(false); // the budget is reached: work stops
    clock.set(10);
    expect(frame1.canStart()).toBe(false); // and stays stopped for the rest of this frame
    expect(frame1.started).toBe(2);

    // The next frame starts a new budget from the current time: the first item runs again.
    const frame2 = createFrameBudget(4, clock.now);
    expect(frame2.canStart()).toBe(true);
    expect(frame2.started).toBe(1);
    clock.set(12); // 2 ms into the second frame: still under the budget
    expect(frame2.canStart()).toBe(true);
    clock.set(14); // 4 ms into the second frame: the budget is reached
    expect(frame2.canStart()).toBe(false);
  });

  it("makes progress of at least one item in every frame, however slow the items are", () => {
    const clock = fakeClock();
    let processed = 0;
    const items = 5;
    for (let frame = 0; frame < items; frame += 1) {
      const budget = createFrameBudget(4, clock.now);
      if (budget.canStart()) {
        processed += 1;
        clock.set(clock.now() + 50); // one item costs 50 ms
      }
    }
    expect(processed).toBe(items);
  });

  it("treats a negative budget as zero", () => {
    const clock = fakeClock();
    const budget = createFrameBudget(-5, clock.now);
    expect(budget.canStart()).toBe(true);
    expect(budget.canStart()).toBe(false);
  });

  it("reads the default clock, performance.now, when none is given", () => {
    const original = performance.now.bind(performance);
    let current = 100;
    performance.now = () => current;
    try {
      const budget = createFrameBudget(4);
      expect(budget.canStart()).toBe(true);
      current = 104;
      expect(budget.canStart()).toBe(false);
    } finally {
      performance.now = original;
    }
  });
});
