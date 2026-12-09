//! Read-only access to the `WoW` install.
//!
//! The install is opened with read-only handles only. This module never creates, writes, renames or deletes a file
//! under the install root, and it never writes back to the client.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use wowread::archive::{ArchiveOpener, ArchiveReader};
use wowread::build_info::{
    config_relative_path, parse_build_config, parse_build_info, select_product,
};
use wowread::casc::CascStorage;
use wowread::index::{LocalIndex, parse_index_file, parse_index_file_name};
use wowread::{Result as ReadResult, WowReadError};

use crate::error::CliError;

/// Opens `Data/data/data.NNN` archives read-only.
#[derive(Debug, Clone)]
pub struct FsArchiveOpener {
    data_dir: PathBuf,
}

impl ArchiveOpener for FsArchiveOpener {
    type Reader = File;

    /// Opens one archive for reading.
    ///
    /// # Arguments
    ///
    /// * `archive` - The `NNN` of `data.NNN`.
    ///
    /// # Returns
    ///
    /// A read-only file handle.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::Source`] when the archive cannot be opened.
    fn open(&mut self, archive: u32) -> ReadResult<File> {
        File::open(self.data_dir.join(format!("data.{archive:03}"))).map_err(WowReadError::Source)
    }
}

/// The product storage of one install, ready for lookups.
pub type InstallStorage = CascStorage<FsArchiveOpener>;

/// Opens the local CASC store of one product: reads the build tables and the local indices, read-only.
///
/// # Arguments
///
/// * `wow_root` - Folder that holds `Data/` and `.build.info`.
/// * `product` - TACT product name, for example `wowf`.
///
/// # Returns
///
/// The storage and the client version.
///
/// # Errors
///
/// Returns [`CliError::Io`] when a file cannot be read, and [`CliError::Read`] when a table is malformed or the
/// product is missing.
pub fn open_install(wow_root: &Path, product: &str) -> Result<(InstallStorage, String), CliError> {
    let build_info_path = wow_root.join(".build.info");
    let build_info_text = read_text(&build_info_path)?;
    let rows = parse_build_info(&build_info_text)?;
    let row = select_product(&rows, product)?;
    let version = row.version().to_owned();

    let data_dir = wow_root.join("Data");
    let config_path = data_dir.join(config_relative_path(row.build_key())?);
    let config = parse_build_config(&read_text(&config_path)?)?;

    let index = load_local_index(&data_dir.join("data"))?;
    let opener = FsArchiveOpener {
        data_dir: data_dir.join("data"),
    };
    let storage = CascStorage::new(index, ArchiveReader::new(opener), config);
    Ok((storage, version))
}

/// Reads a whole text file.
///
/// # Arguments
///
/// * `path` - The file to read.
///
/// # Returns
///
/// The file contents.
///
/// # Errors
///
/// Returns [`CliError::Io`] when the file cannot be read.
fn read_text(path: &Path) -> Result<String, CliError> {
    fs::read_to_string(path).map_err(|source| CliError::Io {
        path: path.display().to_string(),
        source,
    })
}

/// Loads the newest `.idx` of every bucket in the data folder.
///
/// # Arguments
///
/// * `data_dir` - The `Data/data` folder.
///
/// # Returns
///
/// The merged index, buckets in ascending order.
///
/// # Errors
///
/// Returns [`CliError::Io`] when the folder or a file cannot be read, and [`CliError::Read`] when an index file is
/// malformed or the folder holds none.
fn load_local_index(data_dir: &Path) -> Result<LocalIndex, CliError> {
    let entries = fs::read_dir(data_dir).map_err(|source| CliError::Io {
        path: data_dir.display().to_string(),
        source,
    })?;
    let mut newest: BTreeMap<u8, (u32, PathBuf)> = BTreeMap::new();
    for entry in entries {
        let entry = entry.map_err(|source| CliError::Io {
            path: data_dir.display().to_string(),
            source,
        })?;
        let name = entry.file_name();
        let Some((bucket, version)) = name.to_str().and_then(parse_index_file_name) else {
            continue;
        };
        let replace = newest
            .get(&bucket)
            .is_none_or(|(current, _)| version > *current);
        if replace {
            newest.insert(bucket, (version, entry.path()));
        }
    }
    if newest.is_empty() {
        return Err(CliError::Read(WowReadError::Format(format!(
            "no .idx files found in {}",
            data_dir.display()
        ))));
    }
    let mut buckets = Vec::with_capacity(newest.len());
    for (bucket, (_, path)) in newest {
        let raw = fs::read(&path).map_err(|source| CliError::Io {
            path: path.display().to_string(),
            source,
        })?;
        buckets.push(parse_index_file(&raw, bucket)?);
    }
    Ok(LocalIndex::new(buckets))
}
