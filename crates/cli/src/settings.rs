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
    /// Separate volume for the full NPC 3D export (`NPCS3D_DIR`). Optional; only the `npcs-3d` command uses it.
    pub npcs3d_dir: Option<PathBuf>,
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
        Self::from_lookup(require_database, |name| std::env::var(name).ok())
    }

    /// Builds the settings from any variable source, so the rules can be tested without touching the process
    /// environment.
    ///
    /// # Arguments
    ///
    /// * `require_database` - When true, `DATABASE_URL` must be set.
    /// * `lookup` - Returns the raw value of a variable, or `None` when it is unset.
    ///
    /// # Returns
    ///
    /// The settings.
    ///
    /// # Errors
    ///
    /// Returns [`CliError::MissingEnv`] for a missing `WOW_ROOT`, `TILES_DIR`, `CACHE_DIR`, or for a missing
    /// `DATABASE_URL` when `require_database` is set.
    pub fn from_lookup(
        require_database: bool,
        lookup: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, CliError> {
        let wow_root = required(&lookup, "WOW_ROOT")?;
        let tiles_dir = required(&lookup, "TILES_DIR")?;
        let cache_dir = required(&lookup, "CACHE_DIR")?;
        let npcs3d_dir = optional(&lookup, "NPCS3D_DIR").map(PathBuf::from);
        let database_url = optional(&lookup, "DATABASE_URL");
        if require_database && database_url.is_none() {
            return Err(CliError::MissingEnv("DATABASE_URL"));
        }
        Ok(Self {
            wow_root: PathBuf::from(wow_root),
            wow_product: optional(&lookup, "WOW_PRODUCT").unwrap_or_else(|| "wowf".to_owned()),
            tiles_dir: PathBuf::from(tiles_dir),
            cache_dir: PathBuf::from(cache_dir),
            npcs3d_dir,
            database_url,
        })
    }

    /// Reads tile-only settings from process environment variables (`TILES_DIR` required).
    ///
    /// # Returns
    ///
    /// The settings with `WOW_ROOT` and `CACHE_DIR` optional.
    ///
    /// # Errors
    ///
    /// Returns [`CliError::MissingEnv`] when `TILES_DIR` is missing or blank.
    pub fn tiles_only_from_env() -> Result<Self, CliError> {
        Self::tiles_only_from_lookup(|name| std::env::var(name).ok())
    }

    /// Reads tile-only settings from a caller-supplied variable lookup (`TILES_DIR` required).
    ///
    /// # Arguments
    ///
    /// * `lookup` - Returns the value for an environment variable name, if set.
    ///
    /// # Returns
    ///
    /// The settings with `WOW_ROOT` and `CACHE_DIR` defaulting to empty paths when unset.
    ///
    /// # Errors
    ///
    /// Returns [`CliError::MissingEnv`] when `TILES_DIR` is missing or blank.
    pub fn tiles_only_from_lookup(
        lookup: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, CliError> {
        let tiles_dir = required(&lookup, "TILES_DIR")?;
        Ok(Self {
            wow_root: optional(&lookup, "WOW_ROOT")
                .map(PathBuf::from)
                .unwrap_or_default(),
            wow_product: optional(&lookup, "WOW_PRODUCT").unwrap_or_else(|| "wowf".to_owned()),
            tiles_dir: PathBuf::from(tiles_dir),
            cache_dir: optional(&lookup, "CACHE_DIR")
                .map(PathBuf::from)
                .unwrap_or_default(),
            npcs3d_dir: optional(&lookup, "NPCS3D_DIR").map(PathBuf::from),
            database_url: optional(&lookup, "DATABASE_URL"),
        })
    }
}

/// Reads a required variable, trimmed, rejecting empty values.
///
/// # Arguments
///
/// * `lookup` - Returns the raw value of a variable, or `None` when it is unset.
/// * `name` - The variable name.
///
/// # Returns
///
/// The trimmed value.
///
/// # Errors
///
/// Returns [`CliError::MissingEnv`] when the variable is unset or empty.
fn required(
    lookup: &impl Fn(&str) -> Option<String>,
    name: &'static str,
) -> Result<String, CliError> {
    optional(lookup, name).ok_or(CliError::MissingEnv(name))
}

/// Reads an optional variable, trimmed, treating empty values as unset.
///
/// # Arguments
///
/// * `lookup` - Returns the raw value of a variable, or `None` when it is unset.
/// * `name` - The variable name.
///
/// # Returns
///
/// The trimmed value, or `None` when unset or empty.
fn optional(lookup: &impl Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    lookup(name)
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds a lookup over a fixed list of variables.
    fn lookup_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        move |name| {
            owned
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.clone())
        }
    }

    const PATHS: [(&str, &str); 3] = [
        ("WOW_ROOT", "C:/game"),
        ("TILES_DIR", "C:/tiles"),
        ("CACHE_DIR", "C:/cache"),
    ];

    #[test]
    fn from_lookup_with_database_requires_database_url() {
        let err =
            Settings::from_lookup(true, lookup_of(&PATHS)).expect_err("DATABASE_URL is required");
        assert!(matches!(err, CliError::MissingEnv("DATABASE_URL")));
    }

    #[test]
    fn from_lookup_without_database_accepts_missing_database_url() {
        let settings = Settings::from_lookup(false, lookup_of(&PATHS)).expect("settings");
        assert_eq!(settings.database_url, None);
        assert_eq!(settings.wow_product, "wowf");
    }

    #[test]
    fn from_lookup_with_database_reads_database_url_trimmed() {
        let mut pairs = PATHS.to_vec();
        pairs.push(("DATABASE_URL", "  postgres://localhost/app  "));
        let settings = Settings::from_lookup(true, lookup_of(&pairs)).expect("settings");
        assert_eq!(
            settings.database_url.as_deref(),
            Some("postgres://localhost/app")
        );
    }

    #[test]
    fn from_lookup_treats_blank_database_url_as_unset() {
        let mut pairs = PATHS.to_vec();
        pairs.push(("DATABASE_URL", "   "));
        let err = Settings::from_lookup(true, lookup_of(&pairs)).expect_err("blank is unset");
        assert!(matches!(err, CliError::MissingEnv("DATABASE_URL")));
    }

    #[test]
    fn from_lookup_reports_missing_wow_root_first() {
        let err = Settings::from_lookup(false, lookup_of(&[])).expect_err("WOW_ROOT is required");
        assert!(matches!(err, CliError::MissingEnv("WOW_ROOT")));
    }

    #[test]
    fn tiles_only_from_lookup_requires_only_tiles_dir() {
        let settings =
            Settings::tiles_only_from_lookup(lookup_of(&[("TILES_DIR", "/tiles")])).expect("ok");
        assert_eq!(settings.tiles_dir, PathBuf::from("/tiles"));
        assert_eq!(settings.wow_root, PathBuf::new());
        assert_eq!(settings.cache_dir, PathBuf::new());

        let err =
            Settings::tiles_only_from_lookup(lookup_of(&[])).expect_err("TILES_DIR is required");
        assert!(matches!(err, CliError::MissingEnv("TILES_DIR")));
    }
}
