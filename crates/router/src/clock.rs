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

    /// Builds a tighter deadline that preserves `reserve_ms` before `self` expires and optionally
    /// caps the remaining span from `clock.now_us()` to `max_ms`.
    #[must_use]
    pub fn capped_before(&self, clock: &dyn Clock, reserve_ms: u64, max_ms: Option<u64>) -> Self {
        let headroom_micros = reserve_ms.saturating_mul(1_000);
        let reserved_end = self.end_us.saturating_sub(headroom_micros);
        let end_us = match max_ms {
            Some(cap_ms) => {
                let cap_end = clock.now_us().saturating_add(cap_ms.saturating_mul(1_000));
                reserved_end.min(cap_end)
            }
            None => reserved_end,
        };
        Self { end_us }
    }
}
