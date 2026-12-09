//! Environment contract of the importer. The variable names and defaults match the Python importer.

use std::path::PathBuf;

use crate::error::CliError;

/// Environment settings of one run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    /// Folder that holds `Data/` and `.build.info` (`WOW_ROOT`). Opened read-only.
    pub wow_root: PathBuf,
    /// TACT product name (`WOW_PRODUCT`, default `wowf`).
    pub wow_product: String,
    /// Root of the tile volume (`TILES_DIR`).
    pub tiles_dir: PathBuf,
    /// Cache folder for the listfile (`CACHE_DIR`).
    pub cache_dir: PathBuf,
    /// Postgres connection string (`DATABASE_URL`). Optional unless the run writes rows.
    pub database_url: Option<String>,
}

impl Settings {
    /// Reads the settings from the process environment.
    ///
    /// # Arguments
    ///
    /// * `require_database` - When true, `DATABASE_URL` must be set.
    ///
    /// # Returns
    ///
    /// The settings.
    ///
    /// # Errors
    ///
    /// Returns [`CliError::MissingEnv`] for a missing `WOW_ROOT`, `TILES_DIR`, `CACHE_DIR`, or for a missing
    /// `DATABASE_URL` when `require_database` is set.
    pub fn from_env(require_database: bool) -> Result<Self, CliError> {
        let wow_root = required("WOW_ROOT")?;
        let tiles_dir = required("TILES_DIR")?;
        let cache_dir = required("CACHE_DIR")?;
        let database_url = optional("DATABASE_URL");
        if require_database && database_url.is_none() {
            return Err(CliError::MissingEnv("DATABASE_URL"));
        }
        Ok(Self {
            wow_root: PathBuf::from(wow_root),
            wow_product: optional("WOW_PRODUCT").unwrap_or_else(|| "wowf".to_owned()),
            tiles_dir: PathBuf::from(tiles_dir),
            cache_dir: PathBuf::from(cache_dir),
            database_url,
        })
    }
}

/// Reads a required variable, trimmed, rejecting empty values.
///
/// # Arguments
///
/// * `name` - The variable name.
///
/// # Returns
///
/// The trimmed value.
///
/// # Errors
///
/// Returns [`CliError::MissingEnv`] when the variable is unset or empty.
fn required(name: &'static str) -> Result<String, CliError> {
    optional(name).ok_or(CliError::MissingEnv(name))
}

/// Reads an optional variable, trimmed, treating empty values as unset.
///
/// # Arguments
///
/// * `name` - The variable name.
///
/// # Returns
///
/// The trimmed value, or `None` when unset or empty.
fn optional(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}
