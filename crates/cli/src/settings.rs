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
    /// Size in MiB of the model cache of `collision-check` (`COLLISION_MODEL_CACHE_MIB`, default 512).
    pub collision_model_cache_mib: usize,
    /// Curated transport file (`ROUTE_CURATED_FILE`). Only `route-data` needs it.
    pub route_curated_file: Option<PathBuf>,
}

/// Default of `COLLISION_MODEL_CACHE_MIB`.
const DEFAULT_COLLISION_MODEL_CACHE_MIB: usize = 512;

/// Parses the value of `COLLISION_MODEL_CACHE_MIB`.
///
/// # Arguments
///
/// * `value` - The trimmed variable value, `None` when unset or empty.
///
/// # Returns
///
/// The size in MiB: 512 when the variable is unset.
///
/// # Errors
///
/// Returns [`CliError::Usage`] when the value is not a positive integer.
pub fn parse_collision_model_cache_mib(value: Option<&str>) -> Result<usize, CliError> {
    let Some(text) = value else {
        return Ok(DEFAULT_COLLISION_MODEL_CACHE_MIB);
    };
    match text.parse::<usize>() {
        Ok(mib) if mib > 0 => Ok(mib),
        _ => Err(CliError::Usage(format!(
            "COLLISION_MODEL_CACHE_MIB must be a positive integer, got {text:?}"
        ))),
    }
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
            collision_model_cache_mib: DEFAULT_COLLISION_MODEL_CACHE_MIB,
            route_curated_file: optional("ROUTE_CURATED_FILE").map(PathBuf::from),
        })
    }

    /// Applies `COLLISION_MODEL_CACHE_MIB` from the process environment.
    ///
    /// Only `collision-check` calls it, so a bad value never stops another subcommand.
    ///
    /// # Returns
    ///
    /// The settings with the model cache size read from the environment.
    ///
    /// # Errors
    ///
    /// Returns [`CliError::Usage`] when the variable is not a positive integer.
    pub fn with_collision_cache_from_env(mut self) -> Result<Self, CliError> {
        self.collision_model_cache_mib =
            parse_collision_model_cache_mib(optional("COLLISION_MODEL_CACHE_MIB").as_deref())?;
        Ok(self)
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

#[cfg(test)]
mod tests {
    use super::parse_collision_model_cache_mib;
    use crate::error::CliError;

    #[test]
    fn cache_size_defaults_to_512_and_accepts_positive_integers() {
        assert_eq!(parse_collision_model_cache_mib(None).unwrap(), 512);
        assert_eq!(parse_collision_model_cache_mib(Some("64")).unwrap(), 64);
    }

    #[test]
    fn cache_size_rejects_zero_negative_and_text_as_usage_errors() {
        for bad in ["0", "-5", "lots", "1.5", "99999999999999999999999"] {
            let error = parse_collision_model_cache_mib(Some(bad)).unwrap_err();
            assert!(matches!(error, CliError::Usage(_)), "{bad}");
        }
    }
}
