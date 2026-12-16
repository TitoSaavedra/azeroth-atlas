//! JSON comparison helper for the round-trip tests.
#![allow(
    dead_code,
    reason = "shared test support; each test binary uses a subset"
)]

use serde_json::Value;

/// Compares two JSON values member by member, reading every number as `f64`, so `0` equals `0.0`.
pub fn json_eq_f64(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| json_eq_f64(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, x)| b.get(key).is_some_and(|y| json_eq_f64(x, y)))
        }
        _ => left == right,
    }
}
