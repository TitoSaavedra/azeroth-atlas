//! Boot-time configuration for `routerd`, parsed once from environment variables.
//!
//! Every variable is trimmed and empty values are treated as unset. All validation problems are collected into a single
//! [`SettingsError`] so operators see every misconfiguration at once before the daemon exits with status 2.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;

/// Default HTTP port of `routerd`.
pub const DEFAULT_ROUTER_PORT: u16 = 3103;
/// Default bind IP address of `routerd`.
pub const DEFAULT_ROUTER_BIND: IpAddr = IpAddr::V4(Ipv4Addr::UNSPECIFIED);
/// Default resident navmesh tile budget in MiB.
pub const DEFAULT_TILE_BUDGET_MIB: u64 = 384;
/// Minimum allowed resident navmesh tile budget in MiB.
pub const MIN_TILE_BUDGET_MIB: u64 = 64;
/// Maximum allowed resident navmesh tile budget in MiB.
pub const MAX_TILE_BUDGET_MIB: u64 = 65_536;
/// Minimum allowed HTTP worker count.
pub const MIN_HTTP_WORKERS: u32 = 1;
/// Maximum allowed HTTP worker count.
pub const MAX_HTTP_WORKERS: u32 = 64;
/// Default prepare thread count for `WNAV` loading.
pub const DEFAULT_PREPARE_THREADS: u32 = 2;
/// Minimum allowed prepare thread count.
pub const MIN_PREPARE_THREADS: u32 = 1;
/// Maximum allowed prepare thread count.
pub const MAX_PREPARE_THREADS: u32 = 16;
/// Default OpenTelemetry service name resource attribute.
pub const DEFAULT_OTEL_SERVICE_NAME: &str = "wowmap-router";

/// Log level filter for `routerd` events.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogLevel {
    /// Only error events.
    Error,
    /// Error and warning events.
    Warn,
    /// Error, warning and info events.
    Info,
    /// All events including debug.
    Debug,
}

impl LogLevel {
    /// Parses a log level string (`error`, `warn`, `info`, `debug`).
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "error" => Some(Self::Error),
            "warn" => Some(Self::Warn),
            "info" => Some(Self::Info),
            "debug" => Some(Self::Debug),
            _ => None,
        }
    }
}

/// Output format for `routerd` logs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogFormat {
    /// Structured JSON lines.
    Json,
    /// Human-readable plain text lines.
    Plain,
}

impl LogFormat {
    /// Parses a log format string (`json` or `plain`).
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "json" => Some(Self::Json),
            "plain" => Some(Self::Plain),
            _ => None,
        }
    }
}

/// One configuration validation problem.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettingsProblem {
    /// Environment variable name that failed validation.
    pub variable: &'static str,
    /// Human-readable description of why the value was rejected.
    pub message: String,
}

impl fmt::Display for SettingsProblem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.variable, self.message)
    }
}

/// Aggregated validation error containing every boot-time configuration problem.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub struct SettingsError {
    /// Non-empty list of all configuration problems found.
    pub problems: Vec<SettingsProblem>,
}

impl fmt::Display for SettingsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(
            f,
            "invalid routerd settings ({} problem(s)):",
            self.problems.len()
        )?;
        for problem in &self.problems {
            writeln!(f, "  - {problem}")?;
        }
        Ok(())
    }
}

/// Validated boot-time settings of `routerd`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    /// TCP port to listen on (`1..=65535`).
    pub port: u16,
    /// IP address to bind to.
    pub bind: IpAddr,
    /// Root directory containing per-map navmesh directories (`{mapId}/`).
    pub nav_dir: PathBuf,
    /// Directory containing route-data `index.json`, snapshot and area grids.
    pub route_data_dir: PathBuf,
    /// Resident navmesh byte budget across all maps in MiB (`64..=65536`).
    pub tile_budget_mib: u64,
    /// Number of HTTP worker threads (`1..=64`).
    pub http_workers: u32,
    /// Number of scoped threads used to prepare `WNAV` tiles (`1..=16`).
    pub prepare_threads: u32,
    /// Minimum severity of emitted log lines.
    pub log_level: LogLevel,
    /// Output format of emitted log lines.
    pub log_format: LogFormat,
    /// OpenTelemetry `service` resource attribute attached to every log line.
    pub otel_service_name: String,
}

impl Settings {
    /// Reads and validates settings from the current process environment.
    ///
    /// # Errors
    ///
    /// Returns [`SettingsError`] listing every invalid or missing required variable.
    pub fn from_env() -> Result<Self, SettingsError> {
        Self::from_lookup(&|name| std::env::var(name).ok())
    }

    /// Reads and validates settings using `lookup` as the variable source.
    ///
    /// Every value is trimmed and an empty string is treated as unset. All errors are collected before returning.
    ///
    /// # Arguments
    ///
    /// * `lookup` - Function returning the raw string value for an environment variable name, or `None` when unset.
    ///
    /// # Errors
    ///
    /// Returns [`SettingsError`] listing every invalid or missing required variable.
    pub fn from_lookup(lookup: &dyn Fn(&str) -> Option<String>) -> Result<Self, SettingsError> {
        let mut problems = Vec::new();

        let port = parse_u16_range(
            lookup,
            "ROUTER_PORT",
            DEFAULT_ROUTER_PORT,
            1,
            u16::MAX,
            &mut problems,
        );
        let bind = parse_ip(lookup, "ROUTER_BIND", DEFAULT_ROUTER_BIND, &mut problems);
        let nav_dir = parse_required_dir(lookup, "NAV_DIR", &mut problems);
        let route_data_dir = parse_required_dir(lookup, "ROUTE_DATA_DIR", &mut problems);
        let tile_budget_mib = parse_u64_range(
            lookup,
            "ROUTER_TILE_BUDGET_MIB",
            DEFAULT_TILE_BUDGET_MIB,
            MIN_TILE_BUDGET_MIB,
            MAX_TILE_BUDGET_MIB,
            &mut problems,
        );
        let default_workers = default_http_workers();
        let http_workers = parse_u32_range(
            lookup,
            "ROUTER_HTTP_WORKERS",
            default_workers,
            MIN_HTTP_WORKERS,
            MAX_HTTP_WORKERS,
            &mut problems,
        );
        let prepare_threads = parse_u32_range(
            lookup,
            "ROUTER_PREPARE_THREADS",
            DEFAULT_PREPARE_THREADS,
            MIN_PREPARE_THREADS,
            MAX_PREPARE_THREADS,
            &mut problems,
        );
        let log_level = parse_log_level(lookup, &mut problems);
        let log_format = parse_log_format(lookup, &mut problems);
        let otel_service_name = trimmed(lookup, "OTEL_SERVICE_NAME")
            .unwrap_or_else(|| DEFAULT_OTEL_SERVICE_NAME.to_owned());

        if !problems.is_empty() {
            return Err(SettingsError { problems });
        }

        let nav_dir = nav_dir.unwrap_or_default();
        let route_data_dir = route_data_dir.unwrap_or_default();
        Ok(Self {
            port,
            bind,
            nav_dir,
            route_data_dir,
            tile_budget_mib,
            http_workers,
            prepare_threads,
            log_level,
            log_format,
            otel_service_name,
        })
    }

    /// Returns the resident navmesh tile budget in bytes (`tile_budget_mib * 1024 * 1024`).
    #[must_use]
    pub fn tile_budget_bytes(&self) -> u64 {
        self.tile_budget_mib.saturating_mul(1024 * 1024)
    }

    /// Reads and validates only `ROUTER_PORT` from the current process environment.
    ///
    /// Used by `routerd health` and HTTP-client bench modes that do not require `NAV_DIR` or `ROUTE_DATA_DIR`.
    ///
    /// # Errors
    ///
    /// Returns [`SettingsError`] when `ROUTER_PORT` is set and not an integer in `1..=65535`.
    pub fn router_port_from_env() -> Result<u16, SettingsError> {
        Self::router_port_from_lookup(&|name| std::env::var(name).ok())
    }

    /// Reads and validates only `ROUTER_PORT` using `lookup`.
    ///
    /// # Arguments
    ///
    /// * `lookup` - Function returning the raw string value for an environment variable name, or `None` when unset.
    ///
    /// # Errors
    ///
    /// Returns [`SettingsError`] when `ROUTER_PORT` is set and not an integer in `1..=65535`.
    pub fn router_port_from_lookup(
        lookup: &dyn Fn(&str) -> Option<String>,
    ) -> Result<u16, SettingsError> {
        let mut problems = Vec::new();
        let port = parse_u16_range(
            lookup,
            "ROUTER_PORT",
            DEFAULT_ROUTER_PORT,
            1,
            u16::MAX,
            &mut problems,
        );
        if !problems.is_empty() {
            return Err(SettingsError { problems });
        }
        Ok(port)
    }
}

/// Computes the default HTTP worker count: `min(4, available_parallelism)`.
fn default_http_workers() -> u32 {
    let cpus = std::thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get);
    let capped = cpus.min(4);
    u32::try_from(capped).unwrap_or(1)
}

/// Reads and trims a variable, returning `None` when unset or whitespace-only.
fn trimmed(lookup: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    let raw = lookup(name)?;
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    Some(value.to_owned())
}

/// Parses an optional `u16` variable within `[min, max]`.
fn parse_u16_range(
    lookup: &dyn Fn(&str) -> Option<String>,
    name: &'static str,
    default: u16,
    min: u16,
    max: u16,
    problems: &mut Vec<SettingsProblem>,
) -> u16 {
    let Some(raw) = trimmed(lookup, name) else {
        return default;
    };
    match raw.parse::<u16>() {
        Ok(value) if (min..=max).contains(&value) => value,
        _ => {
            problems.push(SettingsProblem {
                variable: name,
                message: format!("must be an integer between {min} and {max}"),
            });
            default
        }
    }
}

/// Parses an optional `u32` variable within `[min, max]`.
fn parse_u32_range(
    lookup: &dyn Fn(&str) -> Option<String>,
    name: &'static str,
    default: u32,
    min: u32,
    max: u32,
    problems: &mut Vec<SettingsProblem>,
) -> u32 {
    let Some(raw) = trimmed(lookup, name) else {
        return default;
    };
    match raw.parse::<u32>() {
        Ok(value) if (min..=max).contains(&value) => value,
        _ => {
            problems.push(SettingsProblem {
                variable: name,
                message: format!("must be an integer between {min} and {max}"),
            });
            default
        }
    }
}

/// Parses an optional `u64` variable within `[min, max]`.
fn parse_u64_range(
    lookup: &dyn Fn(&str) -> Option<String>,
    name: &'static str,
    default: u64,
    min: u64,
    max: u64,
    problems: &mut Vec<SettingsProblem>,
) -> u64 {
    let Some(raw) = trimmed(lookup, name) else {
        return default;
    };
    match raw.parse::<u64>() {
        Ok(value) if (min..=max).contains(&value) => value,
        _ => {
            problems.push(SettingsProblem {
                variable: name,
                message: format!("must be an integer between {min} and {max}"),
            });
            default
        }
    }
}

/// Parses an optional IP address variable.
fn parse_ip(
    lookup: &dyn Fn(&str) -> Option<String>,
    name: &'static str,
    default: IpAddr,
    problems: &mut Vec<SettingsProblem>,
) -> IpAddr {
    let Some(raw) = trimmed(lookup, name) else {
        return default;
    };
    if let Ok(addr) = raw.parse::<IpAddr>() {
        addr
    } else {
        problems.push(SettingsProblem {
            variable: name,
            message: "must be a valid IP address".to_owned(),
        });
        default
    }
}

/// Parses a required directory path variable, verifying the path exists and is a directory.
fn parse_required_dir(
    lookup: &dyn Fn(&str) -> Option<String>,
    name: &'static str,
    problems: &mut Vec<SettingsProblem>,
) -> Option<PathBuf> {
    let Some(raw) = trimmed(lookup, name) else {
        problems.push(SettingsProblem {
            variable: name,
            message: "is required".to_owned(),
        });
        return None;
    };
    let path = PathBuf::from(&raw);
    match std::fs::metadata(&path) {
        Ok(meta) if meta.is_dir() => Some(path),
        Ok(_) => {
            problems.push(SettingsProblem {
                variable: name,
                message: "must be an existing directory, not a file".to_owned(),
            });
            None
        }
        Err(_) => {
            problems.push(SettingsProblem {
                variable: name,
                message: "must be an existing directory".to_owned(),
            });
            None
        }
    }
}

/// Parses `LOG_LEVEL`, defaulting to `LogLevel::Info`.
fn parse_log_level(
    lookup: &dyn Fn(&str) -> Option<String>,
    problems: &mut Vec<SettingsProblem>,
) -> LogLevel {
    let Some(raw) = trimmed(lookup, "LOG_LEVEL") else {
        return LogLevel::Info;
    };
    if let Some(level) = LogLevel::parse(&raw) {
        level
    } else {
        problems.push(SettingsProblem {
            variable: "LOG_LEVEL",
            message: "must be one of error, warn, info, debug".to_owned(),
        });
        LogLevel::Info
    }
}

/// Parses `LOG_FORMAT`, defaulting to `LogFormat::Json`.
fn parse_log_format(
    lookup: &dyn Fn(&str) -> Option<String>,
    problems: &mut Vec<SettingsProblem>,
) -> LogFormat {
    let Some(raw) = trimmed(lookup, "LOG_FORMAT") else {
        return LogFormat::Json;
    };
    if let Some(format) = LogFormat::parse(&raw) {
        format
    } else {
        problems.push(SettingsProblem {
            variable: "LOG_FORMAT",
            message: "must be json or plain".to_owned(),
        });
        LogFormat::Json
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    use super::{
        DEFAULT_OTEL_SERVICE_NAME, DEFAULT_PREPARE_THREADS, DEFAULT_ROUTER_BIND,
        DEFAULT_ROUTER_PORT, DEFAULT_TILE_BUDGET_MIB, LogFormat, LogLevel, Settings,
    };
    use crate::testkit::TempDir;

    fn base_env(nav: &TempDir, route: &TempDir) -> HashMap<String, String> {
        let mut map = HashMap::new();
        map.insert("NAV_DIR".to_owned(), nav.path().display().to_string());
        map.insert(
            "ROUTE_DATA_DIR".to_owned(),
            route.path().display().to_string(),
        );
        map
    }

    fn parse(map: &HashMap<String, String>) -> Result<Settings, super::SettingsError> {
        Settings::from_lookup(&|key| map.get(key).cloned())
    }

    #[test]
    fn defaults_apply_when_only_required_dirs_are_set() {
        let nav = TempDir::new("settings-defaults-nav");
        let route = TempDir::new("settings-defaults-route");
        let env = base_env(&nav, &route);

        let settings = parse(&env).expect("valid defaults");
        assert_eq!(settings.port, DEFAULT_ROUTER_PORT);
        assert_eq!(settings.bind, DEFAULT_ROUTER_BIND);
        assert_eq!(settings.nav_dir, nav.path());
        assert_eq!(settings.route_data_dir, route.path());
        assert_eq!(settings.tile_budget_mib, DEFAULT_TILE_BUDGET_MIB);
        assert_eq!(settings.tile_budget_bytes(), 384 * 1024 * 1024);
        assert!((1..=4).contains(&settings.http_workers));
        assert_eq!(settings.prepare_threads, DEFAULT_PREPARE_THREADS);
        assert_eq!(settings.log_level, LogLevel::Info);
        assert_eq!(settings.log_format, LogFormat::Json);
        assert_eq!(settings.otel_service_name, DEFAULT_OTEL_SERVICE_NAME);
    }

    #[test]
    fn blank_values_equal_unset() {
        let nav = TempDir::new("settings-blank-nav");
        let route = TempDir::new("settings-blank-route");
        let mut env = base_env(&nav, &route);
        env.insert("ROUTER_PORT".to_owned(), "   ".to_owned());
        env.insert("ROUTER_BIND".to_owned(), String::new());
        env.insert("ROUTER_TILE_BUDGET_MIB".to_owned(), "\t ".to_owned());
        env.insert("ROUTER_HTTP_WORKERS".to_owned(), " ".to_owned());
        env.insert("ROUTER_PREPARE_THREADS".to_owned(), String::new());
        env.insert("LOG_LEVEL".to_owned(), "  ".to_owned());
        env.insert("LOG_FORMAT".to_owned(), "\n".to_owned());
        env.insert("OTEL_SERVICE_NAME".to_owned(), "   ".to_owned());

        let settings = parse(&env).expect("blank optional vars fall back to defaults");
        assert_eq!(settings.port, DEFAULT_ROUTER_PORT);
        assert_eq!(settings.bind, DEFAULT_ROUTER_BIND);
        assert_eq!(settings.tile_budget_mib, DEFAULT_TILE_BUDGET_MIB);
        assert_eq!(settings.prepare_threads, DEFAULT_PREPARE_THREADS);
        assert_eq!(settings.log_level, LogLevel::Info);
        assert_eq!(settings.log_format, LogFormat::Json);
        assert_eq!(settings.otel_service_name, DEFAULT_OTEL_SERVICE_NAME);
    }

    #[test]
    fn numeric_variables_accept_both_bounds() {
        let nav = TempDir::new("settings-bounds-nav");
        let route = TempDir::new("settings-bounds-route");

        let mut low = base_env(&nav, &route);
        low.insert("ROUTER_PORT".to_owned(), " 1 ".to_owned());
        low.insert("ROUTER_BIND".to_owned(), "127.0.0.1".to_owned());
        low.insert("ROUTER_TILE_BUDGET_MIB".to_owned(), "64".to_owned());
        low.insert("ROUTER_HTTP_WORKERS".to_owned(), "1".to_owned());
        low.insert("ROUTER_PREPARE_THREADS".to_owned(), "1".to_owned());
        low.insert("LOG_LEVEL".to_owned(), "error".to_owned());
        low.insert("LOG_FORMAT".to_owned(), "plain".to_owned());
        low.insert("OTEL_SERVICE_NAME".to_owned(), "custom-router".to_owned());
        let s_low = parse(&low).expect("lower bounds valid");
        assert_eq!(s_low.port, 1);
        assert_eq!(s_low.bind, IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert_eq!(s_low.tile_budget_mib, 64);
        assert_eq!(s_low.http_workers, 1);
        assert_eq!(s_low.prepare_threads, 1);
        assert_eq!(s_low.log_level, LogLevel::Error);
        assert_eq!(s_low.log_format, LogFormat::Plain);
        assert_eq!(s_low.otel_service_name, "custom-router");

        let mut high = base_env(&nav, &route);
        high.insert("ROUTER_PORT".to_owned(), "65535".to_owned());
        high.insert("ROUTER_BIND".to_owned(), "::1".to_owned());
        high.insert("ROUTER_TILE_BUDGET_MIB".to_owned(), "65536".to_owned());
        high.insert("ROUTER_HTTP_WORKERS".to_owned(), "64".to_owned());
        high.insert("ROUTER_PREPARE_THREADS".to_owned(), "16".to_owned());
        high.insert("LOG_LEVEL".to_owned(), "debug".to_owned());
        high.insert("LOG_FORMAT".to_owned(), "json".to_owned());
        let s_high = parse(&high).expect("upper bounds valid");
        assert_eq!(s_high.port, 65535);
        assert_eq!(s_high.bind, IpAddr::V6(Ipv6Addr::LOCALHOST));
        assert_eq!(s_high.tile_budget_mib, 65536);
        assert_eq!(s_high.http_workers, 64);
        assert_eq!(s_high.prepare_threads, 16);
        assert_eq!(s_high.log_level, LogLevel::Debug);
        assert_eq!(s_high.log_format, LogFormat::Json);
    }

    #[test]
    fn numeric_variables_reject_one_past_each_bound() {
        let nav = TempDir::new("settings-oob-nav");
        let route = TempDir::new("settings-oob-route");

        let cases = [
            ("ROUTER_PORT", "0"),
            ("ROUTER_PORT", "65536"),
            ("ROUTER_TILE_BUDGET_MIB", "63"),
            ("ROUTER_TILE_BUDGET_MIB", "65537"),
            ("ROUTER_HTTP_WORKERS", "0"),
            ("ROUTER_HTTP_WORKERS", "65"),
            ("ROUTER_PREPARE_THREADS", "0"),
            ("ROUTER_PREPARE_THREADS", "17"),
            ("ROUTER_BIND", "not-an-ip"),
            ("LOG_LEVEL", "trace"),
            ("LOG_FORMAT", "yaml"),
        ];
        for (key, value) in cases {
            let mut env = base_env(&nav, &route);
            env.insert(key.to_owned(), value.to_owned());
            let err = parse(&env).expect_err(&format!("{key}={value} must fail"));
            assert_eq!(err.problems.len(), 1, "for {key}={value}");
            assert_eq!(err.problems[0].variable, key);
        }
    }

    #[test]
    fn multiple_bad_values_are_collected_into_one_error() {
        let temp = TempDir::new("settings-multi");
        let file_path = temp.path().join("not-a-dir.txt");
        std::fs::write(&file_path, b"x").expect("write marker file");

        let mut env = HashMap::new();
        env.insert("ROUTER_PORT".to_owned(), "0".to_owned());
        env.insert("ROUTER_BIND".to_owned(), "999.0.0.1".to_owned());
        env.insert("NAV_DIR".to_owned(), "   ".to_owned());
        env.insert("ROUTE_DATA_DIR".to_owned(), file_path.display().to_string());
        env.insert("ROUTER_TILE_BUDGET_MIB".to_owned(), "10".to_owned());
        env.insert("ROUTER_HTTP_WORKERS".to_owned(), "99".to_owned());
        env.insert("ROUTER_PREPARE_THREADS".to_owned(), "0".to_owned());
        env.insert("LOG_LEVEL".to_owned(), "verbose".to_owned());
        env.insert("LOG_FORMAT".to_owned(), "xml".to_owned());

        let err = parse(&env).expect_err("all bad values must be rejected together");
        let vars: Vec<&str> = err.problems.iter().map(|p| p.variable).collect();
        assert_eq!(
            vars,
            vec![
                "ROUTER_PORT",
                "ROUTER_BIND",
                "NAV_DIR",
                "ROUTE_DATA_DIR",
                "ROUTER_TILE_BUDGET_MIB",
                "ROUTER_HTTP_WORKERS",
                "ROUTER_PREPARE_THREADS",
                "LOG_LEVEL",
                "LOG_FORMAT",
            ]
        );
        let text = err.to_string();
        for var in vars {
            assert!(text.contains(var), "display missing {var}");
        }
    }

    #[test]
    fn router_port_from_lookup_validates_only_router_port() {
        let empty: HashMap<String, String> = HashMap::new();
        assert_eq!(
            Settings::router_port_from_lookup(&|k| empty.get(k).cloned()).expect("default port"),
            DEFAULT_ROUTER_PORT
        );

        let mut custom = HashMap::new();
        custom.insert("ROUTER_PORT".to_owned(), "19950".to_owned());
        custom.insert("NAV_DIR".to_owned(), "/does/not/exist".to_owned());
        assert_eq!(
            Settings::router_port_from_lookup(&|k| custom.get(k).cloned()).expect("custom port"),
            19950
        );

        let mut bad = HashMap::new();
        bad.insert("ROUTER_PORT".to_owned(), "0".to_owned());
        let err = Settings::router_port_from_lookup(&|k| bad.get(k).cloned())
            .expect_err("port 0 must fail");
        assert_eq!(err.problems.len(), 1);
        assert_eq!(err.problems[0].variable, "ROUTER_PORT");
    }
}
