//! Budget constants through the public API.

use navmesh::{
    ADT_BAKE_MAX_MS, ADT_BAKE_MEDIAN_MS, ISLANDS_RESERVE_MIB, JOB_PEAK_BYTES,
    RESIDENT_BYTES_PER_FILE_BYTE, SUBTILE_LIBRARY_BYTES, WNAV_MAX_BYTES, WNAV_P95_BYTES,
    WWLK_P95_BYTES,
};

const MIB: u64 = 1024 * 1024;

#[test]
fn size_budgets_equal_the_design() {
    assert_eq!(WNAV_P95_BYTES, 2 * MIB);
    assert_eq!(WNAV_MAX_BYTES, 16 * MIB);
    assert_eq!(WWLK_P95_BYTES, 512 * 1024);
    assert_eq!(JOB_PEAK_BYTES, 512 * MIB);
    assert_eq!(SUBTILE_LIBRARY_BYTES, 384 * MIB);
    assert_eq!(ISLANDS_RESERVE_MIB, 512);
}

#[test]
fn time_budgets_and_resident_factor_equal_the_design() {
    assert_eq!(ADT_BAKE_MEDIAN_MS, 12_000);
    assert_eq!(ADT_BAKE_MAX_MS, 120_000);
    assert!((RESIDENT_BYTES_PER_FILE_BYTE - 0.40).abs() < f64::EPSILON);
}
