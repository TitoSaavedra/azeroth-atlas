//! Tests of the deadline against a manual clock.

use std::sync::atomic::{AtomicU64, Ordering};

use router::{Clock, Deadline};

/// A clock the test moves by hand.
struct ManualClock(AtomicU64);

impl Clock for ManualClock {
    fn now_us(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

#[test]
fn deadline_is_not_passed_at_the_end_microsecond_and_passed_one_after() {
    let clock = ManualClock(AtomicU64::new(500));
    let deadline = Deadline::after(&clock, 2);
    assert!(!deadline.passed(&clock));
    clock.0.store(2_500, Ordering::SeqCst);
    assert!(!deadline.passed(&clock));
    clock.0.store(2_501, Ordering::SeqCst);
    assert!(deadline.passed(&clock));
}

#[test]
fn zero_budget_passes_one_microsecond_later() {
    let clock = ManualClock(AtomicU64::new(10));
    let deadline = Deadline::after(&clock, 0);
    assert!(!deadline.passed(&clock));
    clock.0.store(11, Ordering::SeqCst);
    assert!(deadline.passed(&clock));
}

#[test]
fn budget_saturates_and_never_passes() {
    let clock = ManualClock(AtomicU64::new(u64::MAX - 5));
    let deadline = Deadline::after(&clock, u64::MAX);
    clock.0.store(u64::MAX, Ordering::SeqCst);
    assert!(!deadline.passed(&clock));
}
