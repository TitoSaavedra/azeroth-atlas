//! Size and time budgets of the navmesh bake (the one place these numbers change).

/// 95th percentile size of one `.wnav` file: 2 MiB.
pub const WNAV_P95_BYTES: u64 = 2 * 1024 * 1024;
/// Hard maximum size of one `.wnav` file: 16 MiB.
pub const WNAV_MAX_BYTES: u64 = 16 * 1024 * 1024;
/// 95th percentile size of one `.wwlk` file: 512 KiB.
pub const WWLK_P95_BYTES: u64 = 512 * 1024;
/// Median bake time of one ADT in milliseconds.
pub const ADT_BAKE_MEDIAN_MS: u64 = 12_000;
/// Maximum bake time of one ADT in milliseconds.
pub const ADT_BAKE_MAX_MS: u64 = 120_000;
/// Peak memory of one bake job: 512 MiB.
pub const JOB_PEAK_BYTES: u64 = 512 * 1024 * 1024;
/// Memory held by the sub-tile library: 384 MiB.
pub const SUBTILE_LIBRARY_BYTES: u64 = 384 * 1024 * 1024;
/// Memory reserved for the islands table, in MiB.
pub const ISLANDS_RESERVE_MIB: u64 = 512;
/// Resident bytes estimated per `.wnav` file byte (upper bound calibrated from real bakes).
pub const RESIDENT_BYTES_PER_FILE_BYTE: f64 = 0.40;
