//! The time source of the planner and the request deadline built on it.

/// Time source of the planner; `routerd` passes a monotonic clock, tests a manual one.
pub trait Clock: Send + Sync {
    /// Microseconds since an arbitrary fixed origin; never decreases.
    fn now_us(&self) -> u64;
}

/// A request deadline.
#[derive(Clone, Copy, Debug)]
pub struct Deadline {
    end_us: u64,
}

impl Deadline {
    /// Builds the deadline `budget_ms` milliseconds after the current reading of `clock`.
    ///
    /// The budget is converted to microseconds and the sum saturates at `u64::MAX`, which never passes.
    /// Errors: none.
    #[must_use]
    pub fn after(clock: &dyn Clock, budget_ms: u64) -> Self {
        let budget_micros = budget_ms.saturating_mul(1000);
        let end_us = clock.now_us().saturating_add(budget_micros);
        Self { end_us }
    }

    /// True when the deadline has passed, that is when `clock` reads strictly more than the end.
    #[must_use]
    pub fn passed(&self, clock: &dyn Clock) -> bool {
        clock.now_us() > self.end_us
    }
}
