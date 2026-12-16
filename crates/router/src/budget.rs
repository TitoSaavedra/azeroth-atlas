//! Time, search and cache budget constants of the route planner.
//!
//! Every constant here is a single source of truth for the planner and its callers; each doc comment names
//! the lead check that may adjust it.

/// Default per-request planning deadline in milliseconds. Lead check LC28 may change it.
pub const PLAN_DEADLINE_MS: u64 = 1_500;

/// Maximum walk-edge evaluations per request across all variants and segments before deferring.
/// Lead check LC28 may change it.
pub const MAX_EDGE_EVALS: u32 = 96;

/// Maximum number of chained fallback links for a long walk edge. Lead check LC29 may change it.
pub const CHAIN_MAX_LINKS: usize = 8;

/// Minimum horizontal progress in yards required per link of a chained fallback.
/// Lead check LC29 may change it.
pub const CHAIN_MIN_PROGRESS_YD: f64 = 100.0;

/// Maximum number of terminal-to-terminal walk edges held by the cross-request edge cache.
/// Lead check LC28 may change it.
pub const EDGE_CACHE_MAX_ENTRIES: usize = 4_096;

/// Maximum approximate memory in bytes held by the cross-request edge cache (32 MiB).
/// Lead check LC28 may change it.
pub const EDGE_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;
