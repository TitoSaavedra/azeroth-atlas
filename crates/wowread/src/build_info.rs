//! Client-level tables: the `.build.info` file and the build config it points to.
//!
//! `.build.info` is a pipe-separated table with a typed header, for example `Branch!STRING:0|Active!DEC:1|...`. Each
//! following line is one row. A build config is plain text with `key = value` lines; the value is a list of
//! whitespace-separated tokens, and hex tokens are keys.

use std::collections::HashMap;

use crate::error::{Result, format_error};
use crate::{KEY_LEN, Key};

/// One row of `.build.info`, keyed by the column names of the header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildInfoRow {
    fields: HashMap<String, String>,
}

impl BuildInfoRow {
    /// Returns the `Product` column, for example `wowf`.
    ///
    /// # Returns
    ///
    /// The product name, or an empty string when the column is missing.
    #[must_use]
    pub fn product(&self) -> &str {
        self.field("Product")
    }

    /// Returns the `Build Key` column: the hex key of the build config.
    ///
    /// # Returns
    ///
    /// The build key, or an empty string when the column is missing.
    #[must_use]
    pub fn build_key(&self) -> &str {
        self.field("Build Key")
    }

    /// Returns the `Version` column: the client version, for example `1.60.1.71139`.
    ///
    /// # Returns
    ///
    /// The version, or an empty string when the column is missing.
    #[must_use]
    pub fn version(&self) -> &str {
        self.field("Version")
    }

    /// Returns one column by name.
    ///
    /// # Arguments
    ///
    /// * `name` - Column name from the header, without its type suffix.
    ///
    /// # Returns
    ///
    /// The cell value, or an empty string when the column is missing.
    fn field(&self, name: &str) -> &str {
        self.fields.get(name).map_or("", String::as_str)
    }
}

/// Parses the whole `.build.info` text into rows. Blank lines are ignored.
///
/// # Arguments
///
/// * `text` - The file contents.
///
/// # Returns
///
/// One row per data line, in file order.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the file is empty, the header repeats a column name, or a row has a
/// different number of columns than the header.
pub fn parse_build_info(text: &str) -> Result<Vec<BuildInfoRow>> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let Some((header, rows)) = lines.split_first() else {
        return Err(format_error(".build.info is empty"));
    };
    let names: Vec<&str> = header
        .split('|')
        .map(|column| column.split('!').next().unwrap_or(""))
        .collect();
    let unique: std::collections::HashSet<&str> = names.iter().copied().collect();
    if unique.len() != names.len() {
        return Err(format_error(
            ".build.info header has duplicate column names",
        ));
    }
    let mut parsed = Vec::with_capacity(rows.len());
    for (index, line) in rows.iter().enumerate() {
        let values: Vec<&str> = line.split('|').collect();
        if values.len() != names.len() {
            return Err(format_error(format!(
                ".build.info line {} has {} columns, expected {}",
                index + 2,
                values.len(),
                names.len()
            )));
        }
        let fields = names
            .iter()
            .zip(values)
            .map(|(name, value)| ((*name).to_owned(), value.to_owned()))
            .collect();
        parsed.push(BuildInfoRow { fields });
    }
    Ok(parsed)
}

/// Returns the row whose `Product` column equals `product`.
///
/// # Arguments
///
/// * `rows` - Rows from [`parse_build_info`].
/// * `product` - Product name, for example `wowf`.
///
/// # Returns
///
/// The matching row.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when no row has that product; the message lists the products present.
pub fn select_product<'a>(rows: &'a [BuildInfoRow], product: &str) -> Result<&'a BuildInfoRow> {
    if let Some(row) = rows.iter().find(|row| row.product() == product) {
        return Ok(row);
    }
    let mut available: Vec<&str> = rows.iter().map(BuildInfoRow::product).collect();
    available.sort_unstable();
    available.dedup();
    Err(format_error(format!(
        "product {product:?} not found in .build.info (available: {available:?})"
    )))
}

/// Parsed build config: each key maps to its whitespace-separated tokens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildConfig {
    values: HashMap<String, Vec<String>>,
}

impl BuildConfig {
    /// Returns every token of a key decoded from hex, for example the `root` or `encoding` entries.
    ///
    /// # Arguments
    ///
    /// * `key` - Config key name.
    ///
    /// # Returns
    ///
    /// The decoded 16-byte keys, in order.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when the key is absent, or a token is not 32 hex digits.
    pub fn get_keys(&self, key: &str) -> Result<Vec<Key>> {
        let tokens = self.values.get(key).filter(|tokens| !tokens.is_empty());
        let Some(tokens) = tokens else {
            return Err(format_error(format!("build config has no {key:?} entry")));
        };
        tokens.iter().map(|token| parse_hex_key(token)).collect()
    }

    /// Returns the first decoded key of a config entry.
    ///
    /// # Arguments
    ///
    /// * `key` - Config key name.
    ///
    /// # Returns
    ///
    /// The first 16-byte key of the entry.
    ///
    /// # Errors
    ///
    /// Returns the same errors as [`BuildConfig::get_keys`].
    pub fn first_key(&self, key: &str) -> Result<Key> {
        self.get_keys(key)?
            .first()
            .copied()
            .ok_or_else(|| format_error(format!("build config {key:?} has no key")))
    }
}

/// Parses the text of a build config.
///
/// # Arguments
///
/// * `text` - The config file contents. Lines starting with `#` and blank lines are ignored.
///
/// # Returns
///
/// The parsed config.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a line has no `=` or the config has no entries.
pub fn parse_build_config(text: &str) -> Result<BuildConfig> {
    let mut values = HashMap::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            return Err(format_error(format!(
                "build config line without '=': {:?}",
                line.chars().take(60).collect::<String>()
            )));
        };
        values.insert(
            key.trim().to_owned(),
            value.split_whitespace().map(str::to_owned).collect(),
        );
    }
    if values.is_empty() {
        return Err(format_error("build config has no entries"));
    }
    Ok(BuildConfig { values })
}

/// Returns the path of a config blob relative to `Data/`, derived from the first four hex characters of its key.
///
/// # Arguments
///
/// * `key` - The hex key, at least four characters long.
///
/// # Returns
///
/// The relative path `config/<k[0:2]>/<k[2:4]>/<key>`, with forward slashes.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the key is shorter than four characters.
pub fn config_relative_path(key: &str) -> Result<String> {
    if key.len() < 4 || !key.is_ascii() {
        return Err(format_error(format!(
            "config key is too short or not ASCII: {key:?}"
        )));
    }
    Ok(format!("config/{}/{}/{key}", &key[0..2], &key[2..4]))
}

/// Parses a 32-digit hex string into a 16-byte key.
///
/// # Arguments
///
/// * `token` - The hex text.
///
/// # Returns
///
/// The decoded key.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the text is not exactly 32 hex digits.
fn parse_hex_key(token: &str) -> Result<Key> {
    if token.len() != KEY_LEN * 2 || !token.is_ascii() {
        return Err(format_error(format!(
            "build config key is not 32 hex digits: {token:?}"
        )));
    }
    let mut key = [0u8; KEY_LEN];
    for (index, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&token[index * 2..index * 2 + 2], 16)
            .map_err(|_| format_error(format!("build config key is not hex: {token:?}")))?;
    }
    Ok(key)
}
