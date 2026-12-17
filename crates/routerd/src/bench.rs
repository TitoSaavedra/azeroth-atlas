//! Benchmark runner (`routerd bench`): HTTP timing, churn RSS growth, and in-process memory measurement.
//!
//! Timing and churn modes act as HTTP clients against a running `routerd serve` instance, collecting per-stage
//! percentiles (`snap`, `search`, `legs`, `total`) from each 200 response's `timing` object and counting E8
//! (`stop_unwalkable`) drops. `--memory` runs in-process over `NAV_DIR` and `ROUTE_DATA_DIR` to measure `VmRSS`
//! deltas and resident-to-file byte ratios. On non-Linux hosts where `/proc` is absent, RSS fields serialize as `null`.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use navmesh::index::{AdtStatus, NavIndex};
use navmesh::{
    AdtKey, HALF_MAP_YD, NavWorld, QUERY_NODES_LARGE, QUERY_NODES_SMALL, TILE_YD, sha256,
};
use router::api::{
    ErrorBodyV1, ErrorCode, RouteOptions, RouteResponseV1, RouterProfile, RouterRouteRequestV1,
    StopInput,
};
use router::{Clock, Router, RouterConfig, parse_request};
use serde_json::{Map, Value, json};
use ureq::Agent;

use crate::loader::FsLoader;
use crate::settings::Settings;
use crate::watch::Watcher;

/// Default worker thread count for HTTP timing and churn runs.
pub const DEFAULT_BENCH_WORKERS: usize = 4;

/// Maximum coordinate magnitude accepted by C5 I1 requests, in yards.
const MAX_COORDINATE_YD: f64 = 20_000.0;

/// HTTP client timeout per benchmark request in seconds.
const BENCH_HTTP_TIMEOUT_SECS: u64 = 30;

/// Churn request milestone where baseline `VmRSS` is sampled.
const CHURN_BASELINE_SAMPLE_AT: usize = 1_000;

/// Command-line arguments of `routerd bench`.
#[derive(Clone, Debug)]
pub struct BenchArgs {
    /// Path to a JSON request/generator file.
    pub requests: Option<PathBuf>,
    /// Number of cycling requests for churn RSS measurement.
    pub churn: Option<usize>,
    /// Run in-process memory measurements instead of HTTP timing.
    pub memory: bool,
    /// Number of concurrent HTTP client workers (default 4).
    pub workers: usize,
    /// Explicit PID of `routerd serve` for `/proc/<pid>/status` `VmRSS` sampling.
    pub pid: Option<u32>,
}

/// Summary percentiles for one timing stage in milliseconds.
///
/// Percentiles use the nearest-rank rule on finite samples sorted ascending: for `n > 0` and quantile `q` in
/// `(0, 1]`, the index is `ceil(q * n) - 1`, clamped to `0..n`. For `n == 0`, all numeric fields are `0.0`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StagePercentiles {
    /// 50th percentile (median) in milliseconds.
    pub p50: f64,
    /// 95th percentile in milliseconds.
    pub p95: f64,
    /// 99th percentile in milliseconds.
    pub p99: f64,
    /// Maximum sample in milliseconds.
    pub max: f64,
    /// Number of finite samples included.
    pub n: usize,
}

impl StagePercentiles {
    /// Converts these stage percentiles into a JSON value.
    #[must_use]
    pub fn to_json(self) -> Value {
        json!({
            "p50": self.p50,
            "p95": self.p95,
            "p99": self.p99,
            "max": self.max,
            "n": self.n,
        })
    }
}

/// JSON report emitted to stdout by timing and churn runs.
#[derive(Clone, Debug, PartialEq)]
pub struct BenchTimingReport {
    /// Snap stage timing percentiles.
    pub snap: StagePercentiles,
    /// Search stage timing percentiles.
    pub search: StagePercentiles,
    /// Leg building stage timing percentiles.
    pub legs: StagePercentiles,
    /// End-to-end plan timing percentiles.
    pub total: StagePercentiles,
    /// Count of requests rejected with E8 (`stop_unwalkable`) and dropped from timing percentiles.
    pub dropped_unwalkable: u64,
    /// Count of requests that failed with transport errors or non-E8 error responses.
    pub errors: u64,
    /// Percentage `VmRSS` growth between churn cycle 1,000 and `N`, or `null` when unavailable.
    pub rss_growth_pct: Option<f64>,
}

impl BenchTimingReport {
    /// Converts this report into its stdout JSON object.
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "snap": self.snap.to_json(),
            "search": self.search.to_json(),
            "legs": self.legs.to_json(),
            "total": self.total.to_json(),
            "dropped_unwalkable": self.dropped_unwalkable,
            "errors": self.errors,
            "rssGrowthPct": self.rss_growth_pct,
        })
    }
}

/// Per-map empty-world `VmRSS` delta in KiB.
#[derive(Clone, Debug, PartialEq)]
pub struct EmptyWorldMemory {
    /// Map id.
    pub map_id: u32,
    /// `VmRSS` delta in KiB, or `null` off Linux.
    pub rss_delta_kib: Option<i64>,
}

/// Per-map resident-to-file byte ratio reported by `--memory`.
#[derive(Clone, Debug, PartialEq)]
pub struct MapMemoryRatio {
    /// Map id.
    pub map_id: u32,
    /// Resident navmesh bytes reported by `Router::health`.
    pub resident_bytes: u64,
    /// Sum of baked `WNAV` file bytes in `index.json`.
    pub file_bytes: u64,
    /// `resident_bytes / file_bytes`, or `null` when `file_bytes == 0`.
    pub resident_to_file_ratio: Option<f64>,
}

/// JSON report emitted to stdout by `routerd bench --memory`.
#[derive(Clone, Debug, PartialEq)]
pub struct BenchMemoryReport {
    /// `VmRSS` delta in KiB for creating 64 small-pool queries (`QUERY_NODES_SMALL`).
    pub queries_small_64_delta_kib: Option<i64>,
    /// `VmRSS` delta in KiB for creating 64 large-pool queries (`QUERY_NODES_LARGE`).
    pub queries_large_64_delta_kib: Option<i64>,
    /// Per-map `VmRSS` delta for constructing each empty [`NavWorld::new`].
    pub empty_worlds: Vec<EmptyWorldMemory>,
    /// `VmRSS` delta in KiB for installing route data via the watcher.
    pub route_data_install_delta_kib: Option<i64>,
    /// Per-map resident vs. file byte ratios.
    pub maps: Vec<MapMemoryRatio>,
}

impl BenchMemoryReport {
    /// Converts this report into its stdout JSON object.
    #[must_use]
    pub fn to_json(&self) -> Value {
        let empty_worlds: Vec<Value> = self
            .empty_worlds
            .iter()
            .map(|e| {
                json!({
                    "mapId": e.map_id,
                    "rssDeltaKiB": e.rss_delta_kib,
                })
            })
            .collect();
        let maps: Vec<Value> = self
            .maps
            .iter()
            .map(|m| {
                json!({
                    "mapId": m.map_id,
                    "residentBytes": m.resident_bytes,
                    "fileBytes": m.file_bytes,
                    "residentToFileRatio": m.resident_to_file_ratio,
                })
            })
            .collect();
        json!({
            "queriesSmall64DeltaKiB": self.queries_small_64_delta_kib,
            "queriesLarge64DeltaKiB": self.queries_large_64_delta_kib,
            "emptyWorlds": empty_worlds,
            "routeDataInstallDeltaKiB": self.route_data_install_delta_kib,
            "maps": maps,
        })
    }
}

/// One validation problem found while parsing a benchmark request file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BenchFileProblem {
    /// JSON path of the offending field.
    pub path: String,
    /// Short problem description.
    pub problem: String,
}

impl fmt::Display for BenchFileProblem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.path.is_empty() {
            write!(f, "{}", self.problem)
        } else {
            write!(f, "{}: {}", self.path, self.problem)
        }
    }
}

/// Aggregated error containing every problem found in a benchmark request file.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub struct BenchFileError {
    /// Non-empty list of all validation problems.
    pub problems: Vec<BenchFileProblem>,
}

impl fmt::Display for BenchFileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "invalid bench request file ({} problem(s)):",
            self.problems.len()
        )?;
        for problem in &self.problems {
            writeln!(f, "  - {problem}")?;
        }
        Ok(())
    }
}

/// One static request entry from a bench file (without `profile`, which comes from the file root).
#[derive(Clone, Debug, PartialEq)]
pub struct BenchStaticRequest {
    /// Request stops.
    pub stops: Vec<StopInput>,
    /// Optional request options.
    pub options: Option<RouteOptions>,
}

/// Generator specification from a bench request file.
#[derive(Clone, Debug, PartialEq)]
pub enum BenchGenerator {
    /// Draws point pairs over the baked ADTs of `map_id` separated by `[min_yd, max_yd]`.
    Pairs {
        /// Map id whose `NAV_DIR/{mapId}/index.json` supplies baked ADTs.
        map_id: u32,
        /// Number of pairs to generate.
        count: usize,
        /// Deterministic `SplitMix64` seed.
        seed: u64,
        /// Minimum pair distance in yards.
        min_yd: f64,
        /// Maximum pair distance in yards.
        max_yd: f64,
    },
    /// Draws point pairs uniformly inside an axis-aligned box on `map_id`.
    Box {
        /// Map id of generated stops.
        map_id: u32,
        /// `[x_min, y_min, x_max, y_max]` in yards.
        bounds: [f64; 4],
        /// Number of pairs to generate.
        count: usize,
        /// Deterministic `SplitMix64` seed.
        seed: u64,
    },
}

/// Validated benchmark request file.
#[derive(Clone, Debug, PartialEq)]
pub struct BenchRequestFile {
    /// Shared profile applied to every static and generated request.
    pub profile: RouterProfile,
    /// Explicit static requests.
    pub requests: Vec<BenchStaticRequest>,
    /// Procedural request generators.
    pub generators: Vec<BenchGenerator>,
}

/// Hand-written `SplitMix64` deterministic PRNG for reproducible benchmark point generation.
#[derive(Clone, Copy, Debug)]
pub struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    /// Creates a new generator initialized with `seed`.
    #[must_use]
    pub const fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    /// Advances the generator and returns the next pseudo-random `u64`.
    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Returns a uniform `f64` in `[0.0, 1.0)`.
    #[allow(
        clippy::cast_precision_loss,
        reason = "53-bit mantissa extraction matches standard f64 unit interval conversion"
    )]
    pub fn next_f64(&mut self) -> f64 {
        let bits = self.next_u64() >> 11;
        (bits as f64) * (1.0 / ((1_u64 << 53) as f64))
    }

    /// Returns a uniform index in `0..len` (panics if `len == 0`).
    #[allow(
        clippy::cast_possible_truncation,
        reason = "len fits in usize and remainder is bounded by len"
    )]
    pub fn next_index(&mut self, len: usize) -> usize {
        let len_u64 = u64::try_from(len).unwrap_or(u64::MAX);
        (self.next_u64() % len_u64) as usize
    }
}

/// Computes nearest-rank `p50`, `p95`, `p99`, `max`, and `n` over finite samples in `samples`.
///
/// Exact rule: non-finite values are ignored; remaining values are sorted ascending via `f64::total_cmp`; for
/// `n > 0` and quantile `q`, the selected element is at index `ceil(q * n) - 1`, clamped to `0..n`.
///
/// # Arguments
///
/// * `samples` - Raw timing samples in milliseconds.
#[must_use]
pub fn compute_percentiles(samples: &[f64]) -> StagePercentiles {
    let mut sorted: Vec<f64> = samples.iter().copied().filter(|v| v.is_finite()).collect();
    let n = sorted.len();
    if n == 0 {
        return StagePercentiles {
            p50: 0.0,
            p95: 0.0,
            p99: 0.0,
            max: 0.0,
            n: 0,
        };
    }
    sorted.sort_by(f64::total_cmp);
    StagePercentiles {
        p50: nearest_rank(&sorted, 0.50),
        p95: nearest_rank(&sorted, 0.95),
        p99: nearest_rank(&sorted, 0.99),
        max: sorted[n - 1],
        n,
    }
}

/// Selects the nearest-rank quantile element from a non-empty sorted slice.
#[allow(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "sample counts fit comfortably in f64 mantissa and quantile index is non-negative"
)]
fn nearest_rank(sorted: &[f64], quantile: f64) -> f64 {
    let n = sorted.len();
    let rank = (quantile * (n as f64)).ceil() as usize;
    let idx = rank.saturating_sub(1).min(n - 1);
    sorted[idx]
}

/// Parses `VmRSS` in KiB from the contents of `/proc/<pid>/status`.
///
/// # Arguments
///
/// * `status_text` - Text read from `/proc/<pid>/status`.
#[must_use]
pub fn parse_vm_rss_kib(status_text: &str) -> Option<u64> {
    for line in status_text.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let value_token = rest.split_whitespace().next()?;
            return value_token.parse::<u64>().ok();
        }
    }
    None
}

/// Reads `VmRSS` in KiB for `pid` from `/proc/{pid}/status`, returning `None` when `/proc` is absent or unreadable.
#[must_use]
pub fn read_vm_rss_kib(pid: u32) -> Option<u64> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    parse_vm_rss_kib(&text)
}

/// Reads `VmRSS` in KiB for the current process from `/proc/self/status`, returning `None` off Linux.
#[must_use]
fn read_self_vm_rss_kib() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/self/status").ok()?;
    parse_vm_rss_kib(&text)
}

/// Scans `/proc/*/cmdline` for a process whose command line contains both `routerd` and `serve`.
#[must_use]
pub fn find_routerd_serve_pid() -> Option<u32> {
    let entries = std::fs::read_dir("/proc").ok()?;
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        let Ok(raw_cmdline) = std::fs::read(entry.path().join("cmdline")) else {
            continue;
        };
        if cmdline_matches_routerd_serve(&raw_cmdline) {
            return Some(pid);
        }
    }
    None
}

/// Returns `true` when a NUL-separated `/proc/<pid>/cmdline` buffer invokes `routerd` with `serve`.
#[must_use]
fn cmdline_matches_routerd_serve(raw: &[u8]) -> bool {
    let mut has_routerd = false;
    let mut has_serve = false;
    for part in raw.split(|&b| b == 0) {
        let Ok(arg) = std::str::from_utf8(part) else {
            continue;
        };
        if arg.contains("routerd") {
            has_routerd = true;
        }
        if arg == "serve" {
            has_serve = true;
        }
    }
    has_routerd && has_serve
}

/// Parses and validates a benchmark request file, collecting every problem at once.
///
/// # Arguments
///
/// * `bytes` - Raw UTF-8 JSON bytes of the request file.
///
/// # Errors
///
/// Returns [`BenchFileError`] listing every schema or value problem found.
pub fn parse_bench_file(bytes: &[u8]) -> Result<BenchRequestFile, BenchFileError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| BenchFileError {
        problems: vec![BenchFileProblem {
            path: String::new(),
            problem: "must be valid JSON".to_owned(),
        }],
    })?;
    let Some(root) = value.as_object() else {
        return Err(BenchFileError {
            problems: vec![BenchFileProblem {
                path: String::new(),
                problem: "root must be a JSON object".to_owned(),
            }],
        });
    };

    let mut problems = Vec::new();
    match root.get("version").and_then(Value::as_u64) {
        Some(1) => {}
        Some(_) => problems.push(BenchFileProblem {
            path: "version".to_owned(),
            problem: "must be 1".to_owned(),
        }),
        None => problems.push(BenchFileProblem {
            path: "version".to_owned(),
            problem: "required integer 1".to_owned(),
        }),
    }

    let profile = parse_profile_field(root, &mut problems);
    let requests = parse_static_requests(root, profile.as_ref(), &mut problems);
    let generators = parse_generators(root, &mut problems);

    if requests.is_empty() && generators.is_empty() && problems.is_empty() {
        problems.push(BenchFileProblem {
            path: String::new(),
            problem: "at least one entry in requests or generators is required".to_owned(),
        });
    }

    if !problems.is_empty() {
        return Err(BenchFileError { problems });
    }

    let profile = profile.ok_or_else(|| BenchFileError {
        problems: vec![BenchFileProblem {
            path: "profile".to_owned(),
            problem: "required".to_owned(),
        }],
    })?;

    Ok(BenchRequestFile {
        profile,
        requests,
        generators,
    })
}

/// Validates and deserializes the root `profile` field.
fn parse_profile_field(
    root: &Map<String, Value>,
    problems: &mut Vec<BenchFileProblem>,
) -> Option<RouterProfile> {
    let Some(raw) = root.get("profile") else {
        problems.push(BenchFileProblem {
            path: "profile".to_owned(),
            problem: "required".to_owned(),
        });
        return None;
    };
    if let Ok(profile) = serde_json::from_value::<RouterProfile>(raw.clone()) {
        // Validate profile constraints using router::parse_request against a synthetic envelope.
        let probe = serde_json::json!({
            "version": 1,
            "requestId": "bench-probe",
            "stops": [
                { "mapId": 0, "x": 0.0, "y": 0.0, "z": null },
                { "mapId": 0, "x": 1.0, "y": 1.0, "z": null }
            ],
            "profile": raw
        });
        let probe_bytes = serde_json::to_vec(&probe).unwrap_or_default();
        if let Err(err) = parse_request(&probe_bytes) {
            for detail in err.body.details {
                let path = detail["path"].as_str().unwrap_or("profile").to_owned();
                let prob = detail["problem"].as_str().unwrap_or("invalid").to_owned();
                problems.push(BenchFileProblem {
                    path,
                    problem: prob,
                });
            }
            return None;
        }
        Some(profile)
    } else {
        problems.push(BenchFileProblem {
            path: "profile".to_owned(),
            problem: "invalid RouterProfile object".to_owned(),
        });
        None
    }
}

/// Validates and parses the optional `requests` array.
fn parse_static_requests(
    root: &Map<String, Value>,
    profile: Option<&RouterProfile>,
    problems: &mut Vec<BenchFileProblem>,
) -> Vec<BenchStaticRequest> {
    let Some(raw) = root.get("requests") else {
        return Vec::new();
    };
    let Some(items) = raw.as_array() else {
        problems.push(BenchFileProblem {
            path: "requests".to_owned(),
            problem: "must be an array".to_owned(),
        });
        return Vec::new();
    };

    let mut parsed = Vec::with_capacity(items.len());
    let fallback_profile = serde_json::json!({
        "faction": "horde",
        "level": 60,
        "movementMode": "walk",
        "speedBonusPct": 0,
        "lockedTaxiNodeIds": [],
        "hearthstone": { "enabled": false, "npcId": null, "bind": null },
        "enemyHubWarnings": false
    });
    let profile_val = profile
        .and_then(|p| serde_json::to_value(p).ok())
        .unwrap_or(fallback_profile);

    for (idx, item) in items.iter().enumerate() {
        let base = format!("requests.{idx}");
        let Some(obj) = item.as_object() else {
            problems.push(BenchFileProblem {
                path: base,
                problem: "must be an object".to_owned(),
            });
            continue;
        };
        let mut envelope = obj.clone();
        envelope
            .entry("version".to_owned())
            .or_insert_with(|| Value::from(1));
        envelope
            .entry("requestId".to_owned())
            .or_insert_with(|| Value::String(format!("bench-validate-{idx}")));
        envelope.insert("profile".to_owned(), profile_val.clone());
        let bytes = serde_json::to_vec(&Value::Object(envelope)).unwrap_or_default();
        match parse_request(&bytes) {
            Ok(req) => parsed.push(BenchStaticRequest {
                stops: req.stops,
                options: req.options,
            }),
            Err(err) => {
                for detail in err.body.details {
                    let sub = detail["path"].as_str().unwrap_or("");
                    let path = if sub.is_empty() {
                        base.clone()
                    } else {
                        format!("{base}.{sub}")
                    };
                    let prob = detail["problem"].as_str().unwrap_or("invalid").to_owned();
                    problems.push(BenchFileProblem {
                        path,
                        problem: prob,
                    });
                }
                if err.body.error == ErrorCode::UnsupportedVersion.as_str() {
                    problems.push(BenchFileProblem {
                        path: format!("{base}.version"),
                        problem: "must be 1".to_owned(),
                    });
                }
            }
        }
    }
    parsed
}

/// Validates and parses the optional `generators` array.
fn parse_generators(
    root: &Map<String, Value>,
    problems: &mut Vec<BenchFileProblem>,
) -> Vec<BenchGenerator> {
    let Some(raw) = root.get("generators") else {
        return Vec::new();
    };
    let Some(items) = raw.as_array() else {
        problems.push(BenchFileProblem {
            path: "generators".to_owned(),
            problem: "must be an array".to_owned(),
        });
        return Vec::new();
    };

    let mut generators = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let base = format!("generators.{idx}");
        let Some(obj) = item.as_object() else {
            problems.push(BenchFileProblem {
                path: base,
                problem: "must be an object".to_owned(),
            });
            continue;
        };
        let kind = obj.get("kind").and_then(Value::as_str);
        let map_id = parse_u32_field(obj, "mapId", &base, problems);
        let count = parse_positive_usize_field(obj, "count", &base, problems);
        let seed = parse_u64_field(obj, "seed", &base, problems);

        match kind {
            Some("pairs") => {
                let min_yd = parse_finite_f64_field(obj, "minYd", &base, problems);
                let max_yd = parse_finite_f64_field(obj, "maxYd", &base, problems);
                if let Some(min_v) = min_yd {
                    if min_v < 0.0 {
                        problems.push(BenchFileProblem {
                            path: format!("{base}.minYd"),
                            problem: "must be >= 0".to_owned(),
                        });
                    }
                }
                if let (Some(min_v), Some(max_v)) = (min_yd, max_yd) {
                    if max_v < min_v {
                        problems.push(BenchFileProblem {
                            path: format!("{base}.maxYd"),
                            problem: "must be >= minYd".to_owned(),
                        });
                    } else if let (Some(map_id), Some(count), Some(seed)) = (map_id, count, seed) {
                        if min_v >= 0.0 {
                            generators.push(BenchGenerator::Pairs {
                                map_id,
                                count,
                                seed,
                                min_yd: min_v,
                                max_yd: max_v,
                            });
                        }
                    }
                }
            }
            Some("box") => {
                let bounds = parse_box_field(obj, &base, problems);
                if let (Some(map_id), Some(bounds), Some(count), Some(seed)) =
                    (map_id, bounds, count, seed)
                {
                    generators.push(BenchGenerator::Box {
                        map_id,
                        bounds,
                        count,
                        seed,
                    });
                }
            }
            _ => {
                problems.push(BenchFileProblem {
                    path: format!("{base}.kind"),
                    problem: "must be \"pairs\" or \"box\"".to_owned(),
                });
            }
        }
    }
    generators
}

/// Parses a required `u32` field from a JSON object.
fn parse_u32_field(
    obj: &Map<String, Value>,
    key: &str,
    base: &str,
    problems: &mut Vec<BenchFileProblem>,
) -> Option<u32> {
    let val = obj
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    if val.is_none() {
        problems.push(BenchFileProblem {
            path: format!("{base}.{key}"),
            problem: "must be a non-negative 32-bit integer".to_owned(),
        });
    }
    val
}

/// Parses a required positive `usize` field from a JSON object.
fn parse_positive_usize_field(
    obj: &Map<String, Value>,
    key: &str,
    base: &str,
    problems: &mut Vec<BenchFileProblem>,
) -> Option<usize> {
    let val = obj
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .filter(|&v| v > 0);
    if val.is_none() {
        problems.push(BenchFileProblem {
            path: format!("{base}.{key}"),
            problem: "must be an integer >= 1".to_owned(),
        });
    }
    val
}

/// Parses a required `u64` field from a JSON object.
fn parse_u64_field(
    obj: &Map<String, Value>,
    key: &str,
    base: &str,
    problems: &mut Vec<BenchFileProblem>,
) -> Option<u64> {
    let val = obj.get(key).and_then(Value::as_u64);
    if val.is_none() {
        problems.push(BenchFileProblem {
            path: format!("{base}.{key}"),
            problem: "must be a non-negative integer".to_owned(),
        });
    }
    val
}

/// Parses a required finite `f64` field from a JSON object.
fn parse_finite_f64_field(
    obj: &Map<String, Value>,
    key: &str,
    base: &str,
    problems: &mut Vec<BenchFileProblem>,
) -> Option<f64> {
    let val = obj
        .get(key)
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite());
    if val.is_none() {
        problems.push(BenchFileProblem {
            path: format!("{base}.{key}"),
            problem: "must be a finite number".to_owned(),
        });
    }
    val
}

/// Parses `[xMin, yMin, xMax, yMax]` from `obj["box"]`.
fn parse_box_field(
    obj: &Map<String, Value>,
    base: &str,
    problems: &mut Vec<BenchFileProblem>,
) -> Option<[f64; 4]> {
    let Some(arr) = obj.get("box").and_then(Value::as_array) else {
        problems.push(BenchFileProblem {
            path: format!("{base}.box"),
            problem: "must be an array of 4 finite numbers [xMin, yMin, xMax, yMax]".to_owned(),
        });
        return None;
    };
    if arr.len() != 4 {
        problems.push(BenchFileProblem {
            path: format!("{base}.box"),
            problem: "must have length 4".to_owned(),
        });
        return None;
    }
    let mut vals = [0.0_f64; 4];
    for (i, item) in arr.iter().enumerate() {
        let Some(v) = item.as_f64().filter(|n| n.is_finite()) else {
            problems.push(BenchFileProblem {
                path: format!("{base}.box.{i}"),
                problem: "must be a finite number".to_owned(),
            });
            return None;
        };
        if v.abs() > MAX_COORDINATE_YD {
            problems.push(BenchFileProblem {
                path: format!("{base}.box.{i}"),
                problem: "coordinate out of [-20000, 20000] range".to_owned(),
            });
            return None;
        }
        vals[i] = v;
    }
    if vals[0] >= vals[2] || vals[1] >= vals[3] {
        problems.push(BenchFileProblem {
            path: format!("{base}.box"),
            problem: "requires xMin < xMax and yMin < yMax".to_owned(),
        });
        return None;
    }
    Some(vals)
}

/// Converts an [`AdtKey`] to its frame F `(south_x, north_x, east_y, west_y)` yard bounds.
#[must_use]
pub fn adt_bounds_yd(adt: AdtKey) -> (f64, f64, f64, f64) {
    let north_x = HALF_MAP_YD - f64::from(adt.ay) * TILE_YD;
    let south_x = north_x - TILE_YD;
    let west_y = HALF_MAP_YD - f64::from(adt.ax) * TILE_YD;
    let east_y = west_y - TILE_YD;
    (south_x, north_x, east_y, west_y)
}

/// Generates `count` deterministic two-stop requests inside `[x_min, y_min, x_max, y_max]`.
///
/// # Arguments
///
/// * `map_id` - Map id for every generated stop.
/// * `bounds` - `[x_min, y_min, x_max, y_max]` in yards.
/// * `count` - Number of requests to generate.
/// * `seed` - Deterministic `SplitMix64` seed.
/// * `profile` - Shared player profile.
/// * `next_id` - Running sequence counter for `bench-<n>` request ids.
#[must_use]
pub fn generate_box_requests(
    map_id: u32,
    bounds: [f64; 4],
    count: usize,
    seed: u64,
    profile: &RouterProfile,
    next_id: &mut u64,
) -> Vec<RouterRouteRequestV1> {
    let mut rng = SplitMix64::new(seed);
    let [x_min, y_min, x_max, y_max] = bounds;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let x0 = x_min + rng.next_f64() * (x_max - x_min);
        let y0 = y_min + rng.next_f64() * (y_max - y_min);
        let x1 = x_min + rng.next_f64() * (x_max - x_min);
        let y1 = y_min + rng.next_f64() * (y_max - y_min);
        let id = *next_id;
        *next_id = next_id.saturating_add(1);
        out.push(RouterRouteRequestV1 {
            version: 1,
            request_id: format!("bench-{id}"),
            stops: vec![
                StopInput {
                    map_id,
                    x: x0,
                    y: y0,
                    z: None,
                },
                StopInput {
                    map_id,
                    x: x1,
                    y: y1,
                    z: None,
                },
            ],
            options: None,
            profile: profile.clone(),
        });
    }
    out
}

/// Generates `count` deterministic two-stop requests uniformly over `baked_adts` with pair distances in
/// `[min_yd, max_yd]`.
///
/// # Arguments
///
/// * `map_id` - Map id for every generated stop.
/// * `baked_adts` - Non-empty slice of baked ADTs on `map_id`.
/// * `count` - Number of requests to generate.
/// * `seed` - Deterministic `SplitMix64` seed.
/// * `distance_yd` - `(min_yd, max_yd)` pair distance bounds in yards.
/// * `profile` - Shared player profile.
/// * `next_id` - Running sequence counter for `bench-<n>` request ids.
#[must_use]
pub fn generate_pairs_requests(
    map_id: u32,
    baked_adts: &[AdtKey],
    count: usize,
    seed: u64,
    distance_yd: (f64, f64),
    profile: &RouterProfile,
    next_id: &mut u64,
) -> Vec<RouterRouteRequestV1> {
    if baked_adts.is_empty() {
        return Vec::new();
    }
    let (min_yd, max_yd) = distance_yd;
    let mut rng = SplitMix64::new(seed);
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let adt = baked_adts[rng.next_index(baked_adts.len())];
        let (sx, nx, ey, wy) = adt_bounds_yd(adt);
        let x0 = sx + rng.next_f64() * (nx - sx);
        let y0 = ey + rng.next_f64() * (wy - ey);
        let dist = min_yd + rng.next_f64() * (max_yd - min_yd);
        let angle = rng.next_f64() * std::f64::consts::TAU;
        let x1 = (x0 + dist * angle.cos()).clamp(-MAX_COORDINATE_YD, MAX_COORDINATE_YD);
        let y1 = (y0 + dist * angle.sin()).clamp(-MAX_COORDINATE_YD, MAX_COORDINATE_YD);

        let id = *next_id;
        *next_id = next_id.saturating_add(1);
        out.push(RouterRouteRequestV1 {
            version: 1,
            request_id: format!("bench-{id}"),
            stops: vec![
                StopInput {
                    map_id,
                    x: x0,
                    y: y0,
                    z: None,
                },
                StopInput {
                    map_id,
                    x: x1,
                    y: y1,
                    z: None,
                },
            ],
            options: None,
            profile: profile.clone(),
        });
    }
    out
}

/// Reads baked [`AdtKey`]s for `map_id` from `nav_dir/{map_id}/index.json`.
fn load_baked_adts(nav_dir: &Path, map_id: u32) -> Result<Vec<AdtKey>, String> {
    let index_path = nav_dir.join(map_id.to_string()).join("index.json");
    let bytes = std::fs::read(&index_path)
        .map_err(|err| format!("failed to read {}: {err}", index_path.display()))?;
    let index = NavIndex::parse(&bytes).map_err(|errs| {
        format!(
            "invalid nav index {}: {} problem(s)",
            index_path.display(),
            errs.len()
        )
    })?;
    let mut keys = Vec::new();
    for entry in index.adts {
        if matches!(entry.status, AdtStatus::Baked(_)) {
            if let Ok(key) = AdtKey::new(entry.ax, entry.ay) {
                keys.push(key);
            }
        }
    }
    Ok(keys)
}

/// Builds the full request population from a parsed [`BenchRequestFile`].
fn materialize_population(
    file: &BenchRequestFile,
    nav_dir: Option<&Path>,
) -> Result<Vec<RouterRouteRequestV1>, String> {
    let mut population = Vec::new();
    let mut next_id: u64 = 1;

    for req in &file.requests {
        let id = next_id;
        next_id = next_id.saturating_add(1);
        population.push(RouterRouteRequestV1 {
            version: 1,
            request_id: format!("bench-{id}"),
            stops: req.stops.clone(),
            options: req.options.clone(),
            profile: file.profile.clone(),
        });
    }

    for generator in &file.generators {
        match generator {
            BenchGenerator::Box {
                map_id,
                bounds,
                count,
                seed,
            } => {
                population.extend(generate_box_requests(
                    *map_id,
                    *bounds,
                    *count,
                    *seed,
                    &file.profile,
                    &mut next_id,
                ));
            }
            BenchGenerator::Pairs {
                map_id,
                count,
                seed,
                min_yd,
                max_yd,
            } => {
                let Some(dir) = nav_dir else {
                    return Err("NAV_DIR is required for pairs generators".to_owned());
                };
                let baked = load_baked_adts(dir, *map_id)?;
                if baked.is_empty() {
                    return Err(format!("map {map_id} has no baked ADTs in NAV_DIR"));
                }
                population.extend(generate_pairs_requests(
                    *map_id,
                    &baked,
                    *count,
                    *seed,
                    (*min_yd, *max_yd),
                    &file.profile,
                    &mut next_id,
                ));
            }
        }
    }

    Ok(population)
}

/// Executes `routerd bench` according to `args` and prints the JSON report to stdout.
///
/// # Arguments
///
/// * `args` - Parsed CLI flags for `routerd bench`.
///
/// # Errors
///
/// Returns `(exit_code, message)` where exit code `2` signals a configuration or request-file error and `1` signals
/// a runtime error.
pub fn run(args: &BenchArgs) -> Result<(), (u8, String)> {
    if args.workers == 0 || args.workers > 64 {
        return Err((2, "workers must be between 1 and 64".to_owned()));
    }
    if args.memory {
        let report = run_memory_bench()?;
        let json = serde_json::to_string_pretty(&report.to_json())
            .map_err(|err| (1, format!("failed to serialize memory report: {err}")))?;
        println!("{json}");
        return Ok(());
    }

    let Some(ref req_path) = args.requests else {
        return Err((
            2,
            "--requests <file> is required unless --memory is set".to_owned(),
        ));
    };

    let port = Settings::router_port_from_env().map_err(|err| (2, err.to_string()))?;
    let raw = std::fs::read(req_path)
        .map_err(|err| (2, format!("failed to read {}: {err}", req_path.display())))?;
    let parsed = parse_bench_file(&raw).map_err(|err| (2, err.to_string()))?;

    let nav_dir = std::env::var("NAV_DIR")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let population = materialize_population(&parsed, nav_dir.as_deref()).map_err(|err| (2, err))?;
    if population.is_empty() {
        return Err((2, "benchmark population is empty".to_owned()));
    }

    let report = run_http_bench(port, &population, args.workers, args.churn, args.pid);
    let json = serde_json::to_string_pretty(&report.to_json())
        .map_err(|err| (1, format!("failed to serialize bench report: {err}")))?;
    println!("{json}");
    Ok(())
}

/// Per-stage timing sample buffers collected across HTTP worker threads.
struct StageSamples {
    snap: Vec<f64>,
    search: Vec<f64>,
    legs: Vec<f64>,
    total: Vec<f64>,
}

impl StageSamples {
    fn with_capacity(cap: usize) -> Self {
        Self {
            snap: Vec::with_capacity(cap),
            search: Vec::with_capacity(cap),
            legs: Vec::with_capacity(cap),
            total: Vec::with_capacity(cap),
        }
    }
}

/// Sends one benchmark request and records either stage timings, an E8 drop, or an error.
fn send_one_bench_request(
    agent: &Agent,
    url: &str,
    req: &RouterRouteRequestV1,
    samples: &Mutex<StageSamples>,
    dropped_unwalkable: &AtomicU64,
    errors: &AtomicU64,
) {
    let payload = serde_json::to_vec(req).unwrap_or_default();
    let Ok(resp) = agent
        .post(url)
        .header("Content-Type", "application/json")
        .send(&payload)
    else {
        errors.fetch_add(1, Ordering::Relaxed);
        return;
    };
    let status = resp.status().as_u16();
    let body = resp.into_body().read_to_vec().unwrap_or_default();
    if status == 200 {
        if let Ok(ok_resp) = serde_json::from_slice::<RouteResponseV1>(&body) {
            let mut guard = samples.lock().unwrap_or_else(PoisonError::into_inner);
            guard.snap.push(ok_resp.timing.snap_ms);
            guard.search.push(ok_resp.timing.search_ms);
            guard.legs.push(ok_resp.timing.legs_ms);
            guard.total.push(ok_resp.timing.total_ms);
        } else {
            errors.fetch_add(1, Ordering::Relaxed);
        }
    } else if status == 422
        && serde_json::from_slice::<ErrorBodyV1>(&body)
            .is_ok_and(|e| e.error == ErrorCode::StopUnwalkable.as_str())
    {
        dropped_unwalkable.fetch_add(1, Ordering::Relaxed);
    } else {
        errors.fetch_add(1, Ordering::Relaxed);
    }
}

/// Runs the HTTP timing or churn workload against `http://127.0.0.1:{port}/v1/route`.
#[allow(
    clippy::cast_precision_loss,
    reason = "RSS values in KiB fit cleanly in f64 mantissa"
)]
fn run_http_bench(
    port: u16,
    population: &[RouterRouteRequestV1],
    workers: usize,
    churn: Option<usize>,
    pid: Option<u32>,
) -> BenchTimingReport {
    let url = format!("http://127.0.0.1:{port}/v1/route");
    let total_requests = churn.unwrap_or(population.len());
    let target_pid = churn.and_then(|_| pid.or_else(find_routerd_serve_pid));

    let next_index = AtomicUsize::new(0);
    let completed = AtomicUsize::new(0);
    let dropped_unwalkable = AtomicU64::new(0);
    let errors = AtomicU64::new(0);
    let rss_at_baseline: Mutex<Option<u64>> = Mutex::new(None);
    let samples = Mutex::new(StageSamples::with_capacity(total_requests));

    let worker_count = workers.min(total_requests.max(1));
    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            let url_ref = &url;
            let next_ref = &next_index;
            let done_ref = &completed;
            let drop_ref = &dropped_unwalkable;
            let err_ref = &errors;
            let rss_ref = &rss_at_baseline;
            let samples_ref = &samples;
            scope.spawn(move || {
                let agent: Agent = Agent::config_builder()
                    .timeout_global(Some(Duration::from_secs(BENCH_HTTP_TIMEOUT_SECS)))
                    .http_status_as_error(false)
                    .build()
                    .into();
                loop {
                    let seq = next_ref.fetch_add(1, Ordering::Relaxed);
                    if seq >= total_requests {
                        break;
                    }
                    let mut req = population[seq % population.len()].clone();
                    let req_num = u64::try_from(seq + 1).unwrap_or(u64::MAX);
                    req.request_id = format!("bench-{req_num}");
                    send_one_bench_request(&agent, url_ref, &req, samples_ref, drop_ref, err_ref);

                    let finished = done_ref.fetch_add(1, Ordering::AcqRel) + 1;
                    if finished == CHURN_BASELINE_SAMPLE_AT {
                        if let Some(p) = target_pid {
                            let mut guard = rss_ref.lock().unwrap_or_else(PoisonError::into_inner);
                            *guard = read_vm_rss_kib(p);
                        }
                    }
                }
            });
        }
    });

    let rss_growth_pct = target_pid.and_then(|p| {
        let start_rss = *rss_at_baseline
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let end_rss = read_vm_rss_kib(p);
        match (start_rss, end_rss) {
            (Some(s), Some(e)) if s > 0 => Some(((e as f64 - s as f64) / (s as f64)) * 100.0),
            _ => None,
        }
    });

    let guard = samples.lock().unwrap_or_else(PoisonError::into_inner);
    BenchTimingReport {
        snap: compute_percentiles(&guard.snap),
        search: compute_percentiles(&guard.search),
        legs: compute_percentiles(&guard.legs),
        total: compute_percentiles(&guard.total),
        dropped_unwalkable: dropped_unwalkable.load(Ordering::Relaxed),
        errors: errors.load(Ordering::Relaxed),
        rss_growth_pct,
    }
}

/// Monotonic clock for in-process `--memory` runs.
struct BenchClock {
    epoch: std::time::Instant,
}

impl Clock for BenchClock {
    fn now_us(&self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_micros()).unwrap_or(u64::MAX)
    }
}

/// Computes signed `VmRSS` delta (`after - before`) in KiB when both samples are available.
fn rss_delta_kib(before: Option<u64>, after: Option<u64>) -> Option<i64> {
    let b = i64::try_from(before?).ok()?;
    let a = i64::try_from(after?).ok()?;
    Some(a - b)
}

/// Measures empty [`NavWorld::new`] RSS deltas, baked file byte totals, and 64-query RSS deltas per pool size.
fn measure_worlds_and_queries(
    nav_dir: &Path,
) -> (
    Vec<EmptyWorldMemory>,
    std::collections::BTreeMap<u32, u64>,
    Option<i64>,
    Option<i64>,
) {
    let mut empty_worlds = Vec::new();
    let mut file_bytes_by_map = std::collections::BTreeMap::<u32, u64>::new();
    let mut sample_world: Option<NavWorld> = None;

    if let Ok(entries) = std::fs::read_dir(nav_dir) {
        let mut map_ids: Vec<u32> = entries
            .flatten()
            .filter_map(|e| {
                let ft = e.file_type().ok()?;
                if !ft.is_dir() {
                    return None;
                }
                e.file_name().to_str()?.parse::<u32>().ok()
            })
            .collect();
        map_ids.sort_unstable();

        for map_id in map_ids {
            let map_dir = nav_dir.join(map_id.to_string());
            let Ok(idx_bytes) = std::fs::read(map_dir.join("index.json")) else {
                continue;
            };
            let Ok(index) = NavIndex::parse(&idx_bytes) else {
                continue;
            };
            let baked_bytes: u64 = index
                .adts
                .iter()
                .filter_map(|a| match &a.status {
                    AdtStatus::Baked(b) => Some(b.bytes),
                    _ => None,
                })
                .fold(0_u64, u64::saturating_add);
            file_bytes_by_map.insert(map_id, baked_bytes);

            let Ok(islands_bytes) = std::fs::read(map_dir.join(&index.islands.file)) else {
                continue;
            };
            if sha256(&islands_bytes) != index.islands.sha256 {
                continue;
            }
            let Ok(spec) = index.world_spec(&islands_bytes) else {
                continue;
            };
            let before = read_self_vm_rss_kib();
            if let Ok(world) = NavWorld::new(spec) {
                let after = read_self_vm_rss_kib();
                empty_worlds.push(EmptyWorldMemory {
                    map_id,
                    rss_delta_kib: rss_delta_kib(before, after),
                });
                if sample_world.is_none() {
                    sample_world = Some(world);
                }
            }
        }
    }

    let measure_64 = |max_nodes: usize| {
        sample_world.as_ref().and_then(|world| {
            let before = read_self_vm_rss_kib();
            let mut queries = Vec::with_capacity(64);
            for _ in 0..64 {
                if let Ok(q) = world.query(max_nodes) {
                    queries.push(q);
                }
            }
            let after = read_self_vm_rss_kib();
            drop(queries);
            rss_delta_kib(before, after)
        })
    };

    let small_delta = measure_64(QUERY_NODES_SMALL);
    let large_delta = measure_64(QUERY_NODES_LARGE);
    (empty_worlds, file_bytes_by_map, small_delta, large_delta)
}

/// Runs in-process `--memory` measurements from `NAV_DIR` and `ROUTE_DATA_DIR`.
#[allow(
    clippy::cast_precision_loss,
    reason = "byte counts fit comfortably in f64 for ratio reporting"
)]
fn run_memory_bench() -> Result<BenchMemoryReport, (u8, String)> {
    let settings = Settings::from_env().map_err(|err| (2, err.to_string()))?;
    let (empty_worlds, file_bytes_by_map, queries_small_64_delta_kib, queries_large_64_delta_kib) =
        measure_worlds_and_queries(&settings.nav_dir);

    let tile_budget_bytes = settings.tile_budget_bytes();
    let prepare_threads = usize::try_from(settings.prepare_threads).unwrap_or(1);
    let loader = Arc::new(FsLoader::new(settings.nav_dir.clone(), prepare_threads));
    let clock = Arc::new(BenchClock {
        epoch: std::time::Instant::now(),
    });
    let router = Arc::new(Router::new(
        RouterConfig { tile_budget_bytes },
        loader,
        clock,
    ));
    let mut watcher = Watcher::new(
        Arc::clone(&router),
        settings.nav_dir,
        settings.route_data_dir,
        settings.http_workers,
        tile_budget_bytes,
    );

    let before_install = read_self_vm_rss_kib();
    watcher.poll_once();
    let after_install = read_self_vm_rss_kib();
    let route_data_install_delta_kib = rss_delta_kib(before_install, after_install);

    let (_status, health) = router.health();
    let maps = health
        .maps
        .iter()
        .map(|m| {
            let file_bytes = file_bytes_by_map.get(&m.map_id).copied().unwrap_or(0);
            let resident_to_file_ratio = if file_bytes > 0 {
                // In lazy mode only a subset of ADTs is loaded into memory; normalize total file
                // bytes to the loaded fraction so the ratio reflects true resident-to-file overhead.
                let effective_file_bytes =
                    if m.adts_resident > 0 && m.adts_known > 0 && m.adts_resident < m.adts_known {
                        (file_bytes as f64) * (f64::from(m.adts_resident) / f64::from(m.adts_known))
                    } else {
                        file_bytes as f64
                    };
                if effective_file_bytes > 0.0 {
                    Some((m.resident_bytes as f64) / effective_file_bytes)
                } else {
                    None
                }
            } else {
                None
            };
            MapMemoryRatio {
                map_id: m.map_id,
                resident_bytes: m.resident_bytes,
                file_bytes,
                resident_to_file_ratio,
            }
        })
        .collect();

    Ok(BenchMemoryReport {
        queries_small_64_delta_kib,
        queries_large_64_delta_kib,
        empty_worlds,
        route_data_install_delta_kib,
        maps,
    })
}

#[cfg(test)]
mod tests {
    use navmesh::AdtKey;
    use router::api::{HearthstoneInput, HubFaction, MovementModeInput, RouterProfile};
    use serde_json::Value;

    use super::{
        BenchGenerator, BenchTimingReport, adt_bounds_yd, compute_percentiles,
        generate_box_requests, generate_pairs_requests, parse_bench_file, parse_vm_rss_kib,
    };

    fn sample_profile() -> RouterProfile {
        RouterProfile {
            faction: HubFaction::Horde,
            level: 60,
            movement_mode: MovementModeInput::Mount60,
            speed_bonus_pct: 0,
            locked_taxi_node_ids: Vec::new(),
            hearthstone: HearthstoneInput {
                enabled: false,
                npc_id: None,
                bind: None,
            },
            enemy_hub_warnings: true,
        }
    }

    #[test]
    fn percentiles_follow_nearest_rank_for_n_1_2_100() {
        let one = compute_percentiles(&[12.5]);
        assert_eq!(one.n, 1);
        assert!((one.p50 - 12.5).abs() < f64::EPSILON);
        assert!((one.p95 - 12.5).abs() < f64::EPSILON);
        assert!((one.p99 - 12.5).abs() < f64::EPSILON);
        assert!((one.max - 12.5).abs() < f64::EPSILON);

        let two = compute_percentiles(&[20.0, 10.0]);
        assert_eq!(two.n, 2);
        assert!((two.p50 - 10.0).abs() < f64::EPSILON);
        assert!((two.p95 - 20.0).abs() < f64::EPSILON);
        assert!((two.p99 - 20.0).abs() < f64::EPSILON);
        assert!((two.max - 20.0).abs() < f64::EPSILON);

        let hundred_samples: Vec<f64> = (1..=100).rev().map(f64::from).collect();
        let hundred = compute_percentiles(&hundred_samples);
        assert_eq!(hundred.n, 100);
        assert!((hundred.p50 - 50.0).abs() < f64::EPSILON);
        assert!((hundred.p95 - 95.0).abs() < f64::EPSILON);
        assert!((hundred.p99 - 99.0).abs() < f64::EPSILON);
        assert!((hundred.max - 100.0).abs() < f64::EPSILON);

        let empty = compute_percentiles(&[]);
        assert_eq!(empty.n, 0);
        assert!(empty.p50.abs() < f64::EPSILON);
    }

    #[test]
    fn parse_bench_file_collects_every_problem_and_parses_valid_file() {
        let invalid = br#"{
            "version": 2,
            "profile": { "faction": "neutral" },
            "requests": [
                { "stops": [ { "mapId": 0, "x": 0, "y": 0 } ] }
            ],
            "generators": [
                { "kind": "pairs", "mapId": 0, "count": 0, "seed": 1, "minYd": 500, "maxYd": 100 },
                { "kind": "box", "mapId": 0, "box": [10, 10, 5, 20], "count": 2, "seed": 2 },
                { "kind": "unknown", "mapId": 0, "count": 1, "seed": 3 }
            ]
        }"#;
        let err = parse_bench_file(invalid).expect_err("must reject invalid bench file");
        let paths: Vec<&str> = err.problems.iter().map(|p| p.path.as_str()).collect();
        assert!(paths.contains(&"version"));
        assert!(paths.contains(&"profile"));
        assert!(paths.contains(&"requests.0.stops"));
        assert!(paths.contains(&"generators.0.count"));
        assert!(paths.contains(&"generators.0.maxYd"));
        assert!(paths.contains(&"generators.1.box"));
        assert!(paths.contains(&"generators.2.kind"));

        let valid = br#"{
            "version": 1,
            "profile": {
                "faction": "horde",
                "level": 60,
                "movementMode": "mount60",
                "speedBonusPct": 0,
                "lockedTaxiNodeIds": [],
                "hearthstone": { "enabled": false, "npcId": null, "bind": null },
                "enemyHubWarnings": true
            },
            "requests": [
                {
                    "stops": [
                        { "mapId": 0, "x": 10.0, "y": 20.0, "z": null },
                        { "mapId": 0, "x": 100.0, "y": 200.0, "z": null }
                    ]
                }
            ],
            "generators": [
                { "kind": "pairs", "mapId": 0, "count": 3, "seed": 42, "minYd": 50.0, "maxYd": 500.0 },
                { "kind": "box", "mapId": 1, "box": [-100.0, -50.0, 100.0, 50.0], "count": 2, "seed": 99 }
            ]
        }"#;
        let parsed = parse_bench_file(valid).expect("valid bench file");
        assert_eq!(parsed.requests.len(), 1);
        assert_eq!(parsed.generators.len(), 2);
        assert!(matches!(
            parsed.generators[0],
            BenchGenerator::Pairs {
                map_id: 0,
                count: 3,
                seed: 42,
                ..
            }
        ));
        assert!(matches!(
            parsed.generators[1],
            BenchGenerator::Box {
                map_id: 1,
                count: 2,
                seed: 99,
                ..
            }
        ));
    }

    #[test]
    fn generators_are_deterministic_and_within_box_or_baked_adts() {
        let profile = sample_profile();
        let bounds = [-250.0, -100.0, 250.0, 100.0];
        let mut id_a = 1;
        let mut id_b = 1;
        let box_a = generate_box_requests(1, bounds, 16, 12345, &profile, &mut id_a);
        let box_b = generate_box_requests(1, bounds, 16, 12345, &profile, &mut id_b);
        assert_eq!(box_a, box_b);
        for (i, req) in box_a.iter().enumerate() {
            assert_eq!(req.request_id, format!("bench-{}", i + 1));
            for stop in &req.stops {
                assert_eq!(stop.map_id, 1);
                assert!((bounds[0]..=bounds[2]).contains(&stop.x));
                assert!((bounds[1]..=bounds[3]).contains(&stop.y));
            }
        }

        let adt = AdtKey::new(32, 32).expect("valid adt");
        let (sx, nx, ey, wy) = adt_bounds_yd(adt);
        let mut pid_a = 1;
        let mut pid_b = 1;
        let pairs_a =
            generate_pairs_requests(0, &[adt], 12, 777, (50.0, 150.0), &profile, &mut pid_a);
        let pairs_b =
            generate_pairs_requests(0, &[adt], 12, 777, (50.0, 150.0), &profile, &mut pid_b);
        assert_eq!(pairs_a, pairs_b);
        for req in &pairs_a {
            let s0 = req.stops[0];
            let s1 = req.stops[1];
            assert!((sx..=nx).contains(&s0.x));
            assert!((ey..=wy).contains(&s0.y));
            let dist = (s1.x - s0.x).hypot(s1.y - s0.y);
            assert!(
                (49.999..=150.001).contains(&dist),
                "expected distance in [50, 150], got {dist}"
            );
        }
    }

    #[test]
    fn parse_vm_rss_kib_reads_proc_status_text() {
        let status = "Name:\trouterd\nUmask:\t0022\nVmPeak:\t  123456 kB\nVmRSS:\t   45678 kB\nThreads:\t6\n";
        assert_eq!(parse_vm_rss_kib(status), Some(45_678));
        assert_eq!(parse_vm_rss_kib("Name:\trouterd\nThreads:\t1\n"), None);
        assert_eq!(parse_vm_rss_kib("VmRSS:\tnot-a-number kB\n"), None);
    }

    #[test]
    fn timing_report_serializes_expected_output_keys() {
        let report = BenchTimingReport {
            snap: compute_percentiles(&[1.0, 2.0]),
            search: compute_percentiles(&[3.0, 4.0]),
            legs: compute_percentiles(&[0.5, 1.5]),
            total: compute_percentiles(&[4.5, 7.5]),
            dropped_unwalkable: 2,
            errors: 0,
            rss_growth_pct: None,
        };
        let value: Value = report.to_json();
        for stage in ["snap", "search", "legs", "total"] {
            let obj = value[stage].as_object().expect("stage object");
            for key in ["p50", "p95", "p99", "max", "n"] {
                assert!(obj.contains_key(key), "missing {stage}.{key}");
            }
        }
        assert_eq!(value["dropped_unwalkable"], 2);
        assert_eq!(value["errors"], 0);
        assert!(value["rssGrowthPct"].is_null());
    }

    #[test]
    fn parse_bench_file_never_panics_on_malformed_or_fuzzed_inputs() {
        let corpus: &[&[u8]] = &[
            b"",
            b"null",
            b"[]",
            b"{}",
            b"{\"version\":1}",
            b"\xff\xfe\xfd",
            b"{\"version\":1,\"profile\":null,\"requests\":[null,123],\"generators\":[null,{\"kind\":\"box\",\"box\":[1,2,3]}]}",
        ];
        for bytes in corpus {
            let res = parse_bench_file(bytes);
            assert!(res.is_err(), "malformed input must return Err");
        }
    }
}
