//! Writes and downloads. Every output is written through a `.part` file and renamed into place.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use crate::error::CliError;

/// Community listfile download address.
pub const LISTFILE_URL: &str =
    "https://github.com/wowdev/wow-listfile/releases/latest/download/community-listfile.csv";

/// File name of the cached listfile inside the cache folder.
pub const LISTFILE_NAME: &str = "community-listfile.csv";

/// User agent sent with the listfile request. It names the tool, not a person.
const USER_AGENT: &str = "wowmap-import (local read-only client importer)";

/// Writes bytes to `path` atomically: the content goes to `<name>.part` first, then the file is renamed into place.
///
/// The parent folder is created when missing. An interrupted run leaves only the `.part` file behind.
///
/// # Arguments
///
/// * `path` - The final file path.
/// * `bytes` - The complete file content.
///
/// # Errors
///
/// Returns [`CliError::Io`] when the folder, the temporary file or the rename fails.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), CliError> {
    let temporary = part_path(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| io_error(parent, source))?;
    }
    fs::write(&temporary, bytes).map_err(|source| io_error(&temporary, source))?;
    fs::rename(&temporary, path).map_err(|source| io_error(path, source))
}

/// Returns the temporary name of a final path: the same name with `.part` appended.
///
/// # Arguments
///
/// * `path` - The final path.
///
/// # Returns
///
/// The temporary path, in the same folder.
pub fn part_path(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(std::ffi::OsStr::to_os_string)
        .unwrap_or_default();
    name.push(".part");
    path.with_file_name(name)
}

/// Makes sure the community listfile is in the cache, downloading it once when it is missing or empty.
///
/// # Arguments
///
/// * `cache_file` - Where the listfile lives in the cache.
/// * `headers` - Extra request headers, for example the W3C `traceparent`.
///
/// # Returns
///
/// The path of the cached listfile.
///
/// # Errors
///
/// Returns [`CliError::Http`] when the request fails or the body cannot be read, and [`CliError::Io`] when the file cannot
/// be written.
pub fn ensure_listfile(
    cache_file: &Path,
    headers: &HashMap<String, String>,
) -> Result<PathBuf, CliError> {
    if fs::metadata(cache_file).is_ok_and(|meta| meta.is_file() && meta.len() > 0) {
        return Ok(cache_file.to_path_buf());
    }
    if let Some(parent) = cache_file.parent() {
        fs::create_dir_all(parent).map_err(|source| io_error(parent, source))?;
    }
    let mut request = ureq::get(LISTFILE_URL).header("User-Agent", USER_AGENT);
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let response = request
        .call()
        .map_err(|error| CliError::Http(error.to_string()))?;
    let (_, body) = response.into_parts();
    let mut reader = body.into_reader();

    let temporary = part_path(cache_file);
    let mut target = File::create(&temporary).map_err(|source| io_error(&temporary, source))?;
    io::copy(&mut reader, &mut target).map_err(|source| io_error(&temporary, source))?;
    target
        .flush()
        .map_err(|source| io_error(&temporary, source))?;
    drop(target);
    fs::rename(&temporary, cache_file).map_err(|source| io_error(cache_file, source))?;
    Ok(cache_file.to_path_buf())
}

/// Wraps an I/O error with the path it concerns.
///
/// # Arguments
///
/// * `path` - The path of the operation.
/// * `source` - The underlying error.
///
/// # Returns
///
/// The [`CliError::Io`] value.
fn io_error(path: &Path, source: io::Error) -> CliError {
    CliError::Io {
        path: path.display().to_string(),
        source,
    }
}
