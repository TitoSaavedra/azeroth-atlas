//! Read-only facade over one product's local CASC storage.
//!
//! Resolution chain: `FileDataID` -> root -> content key -> encoding -> encoding key -> local index -> archive -> BLTE
//! -> bytes. The root and encoding files are decoded once, on first use. Resolved IDs and keys are memoized, so repeated
//! lookups never scan the root again.
//!
//! A `FileDataID` can have several root records (locale or resolution variants). [`CascStorage::read_fdid`] prefers the
//! best-locale record when it is installed, and otherwise uses any variant present in the local indices.

use std::collections::{HashMap, HashSet};
use std::fmt::Write;

use crate::Key;
use crate::archive::{ArchiveOpener, ArchiveReader};
use crate::blte::decode_blte;
use crate::build_info::BuildConfig;
use crate::encoding::EncodingFile;
use crate::error::{Result, WowReadError, format_error};
use crate::index::LocalIndex;
use crate::root::RootFile;

/// Resolves `FileDataIDs` to bytes through the local CASC indices, root and encoding files.
pub struct CascStorage<O: ArchiveOpener> {
    index: LocalIndex,
    archives: ArchiveReader<O>,
    config: BuildConfig,
    encoding: Option<EncodingFile>,
    root: Option<RootFile>,
    ckey_by_fdid: HashMap<u32, Key>,
    ekey_by_ckey: HashMap<Key, Key>,
    local_ekey_by_fdid: HashMap<u32, Key>,
    missing_local_fdids: HashSet<u32>,
}

impl<O: ArchiveOpener> CascStorage<O> {
    /// Creates a storage from its parts. Nothing is read until the first lookup.
    ///
    /// # Arguments
    ///
    /// * `index` - The merged local indices of the product.
    /// * `archives` - Reader over the `data.NNN` archives.
    /// * `config` - The parsed build config, which names the root and encoding files.
    ///
    /// # Returns
    ///
    /// The storage.
    pub fn new(index: LocalIndex, archives: ArchiveReader<O>, config: BuildConfig) -> Self {
        Self {
            index,
            archives,
            config,
            encoding: None,
            root: None,
            ckey_by_fdid: HashMap::new(),
            ekey_by_ckey: HashMap::new(),
            local_ekey_by_fdid: HashMap::new(),
            missing_local_fdids: HashSet::new(),
        }
    }

    /// Reads and decodes the BLTE content of an encoding key.
    ///
    /// # Arguments
    ///
    /// * `ekey` - The encoding key to read.
    ///
    /// # Returns
    ///
    /// The decoded content.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::MissingFile`] when the key is not in the local indices, the archive errors of
    /// [`ArchiveReader::read`], and the BLTE errors of [`decode_blte`] (including encrypted blocks).
    pub fn read_ekey(&mut self, ekey: &Key) -> Result<Vec<u8>> {
        let location = self.index.find(ekey).ok_or_else(|| {
            WowReadError::MissingFile(format!(
                "encoding key {} is not in the local indices",
                to_hex(ekey)
            ))
        })?;
        let raw = self.archives.read(location)?;
        decode_blte(&raw)
    }

    /// Maps `FileDataIDs` to their best-locale encoding keys. IDs that cannot be resolved are left out.
    ///
    /// # Arguments
    ///
    /// * `fdids` - `FileDataIDs` to resolve.
    ///
    /// # Returns
    ///
    /// The encoding key of each resolvable `FileDataID`.
    ///
    /// # Errors
    ///
    /// Returns the errors of reading the root and encoding files, or of their lookups.
    pub fn locate_fdids(&mut self, fdids: &HashSet<u32>) -> Result<HashMap<u32, Key>> {
        let missing: HashSet<u32> = fdids
            .iter()
            .copied()
            .filter(|fdid| !self.ckey_by_fdid.contains_key(fdid))
            .collect();
        if !missing.is_empty() {
            self.ensure_root()?;
            let resolved = self
                .root
                .as_ref()
                .map(|root| root.resolve(&missing))
                .unwrap_or_default();
            self.ckey_by_fdid.extend(resolved);
        }

        let ckeys: Vec<(u32, Key)> = fdids
            .iter()
            .filter_map(|fdid| self.ckey_by_fdid.get(fdid).map(|ckey| (*fdid, *ckey)))
            .collect();
        let unknown: HashSet<Key> = ckeys
            .iter()
            .map(|(_, ckey)| *ckey)
            .filter(|ckey| !self.ekey_by_ckey.contains_key(ckey))
            .collect();
        if !unknown.is_empty() {
            let found = self.lookup_ekeys(unknown)?;
            self.ekey_by_ckey.extend(found);
        }
        Ok(ckeys
            .into_iter()
            .filter_map(|(fdid, ckey)| self.ekey_by_ckey.get(&ckey).map(|ekey| (fdid, *ekey)))
            .collect())
    }

    /// Maps `FileDataIDs` to locally indexed encoding keys, trying every root variant in locale order.
    ///
    /// Unlike [`CascStorage::locate_fdids`], this inspects all candidate records and keeps the first whose encoding key
    /// is present in the local indices.
    ///
    /// # Arguments
    ///
    /// * `fdids` - `FileDataIDs` to resolve against the local indices.
    ///
    /// # Returns
    ///
    /// The encoding key of each locally available `FileDataID`. Missing or remote-only IDs are left out.
    ///
    /// # Errors
    ///
    /// Returns the errors of reading the root and encoding files, or of their lookups.
    pub fn locate_local_fdids(&mut self, fdids: &HashSet<u32>) -> Result<HashMap<u32, Key>> {
        let pending: HashSet<u32> = fdids
            .iter()
            .copied()
            .filter(|fdid| {
                !self.local_ekey_by_fdid.contains_key(fdid)
                    && !self.missing_local_fdids.contains(fdid)
            })
            .collect();
        if !pending.is_empty() {
            self.ensure_root()?;
            let candidates = self
                .root
                .as_ref()
                .map(|root| root.resolve_candidates(&pending))
                .unwrap_or_default();
            let unknown: HashSet<Key> = candidates
                .values()
                .flatten()
                .copied()
                .filter(|ckey| !self.ekey_by_ckey.contains_key(ckey))
                .collect();
            if !unknown.is_empty() {
                let found = self.lookup_ekeys(unknown)?;
                self.ekey_by_ckey.extend(found);
            }
            for fdid in pending {
                let matched = candidates
                    .get(&fdid)
                    .into_iter()
                    .flatten()
                    .filter_map(|ckey| self.ekey_by_ckey.get(ckey).copied())
                    .find(|ekey| self.index.find(ekey).is_some());
                match matched {
                    Some(ekey) => {
                        self.local_ekey_by_fdid.insert(fdid, ekey);
                    }
                    None => {
                        self.missing_local_fdids.insert(fdid);
                    }
                }
            }
        }
        Ok(fdids
            .iter()
            .filter_map(|fdid| self.local_ekey_by_fdid.get(fdid).map(|ekey| (*fdid, *ekey)))
            .collect())
    }

    /// Returns the decoded content of one `FileDataID`.
    ///
    /// The best-locale variant is used when it is installed. Otherwise the first variant present in the local indices
    /// wins, so a partial install never hides a file that exists under another variant.
    ///
    /// # Arguments
    ///
    /// * `fdid` - The `FileDataID` to read.
    ///
    /// # Returns
    ///
    /// The decoded file bytes.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::MissingFile`] when no variant resolves, or none is installed locally. Other variants of
    /// the read chain are propagated.
    pub fn read_fdid(&mut self, fdid: u32) -> Result<Vec<u8>> {
        let wanted = HashSet::from([fdid]);
        let preferred = self.locate_fdids(&wanted)?.remove(&fdid);
        let installed = preferred.filter(|ekey| self.index.find(ekey).is_some());
        if let Some(ekey) = installed {
            return self.read_ekey(&ekey);
        }
        if let Some(ekey) = self.locate_local_fdids(&wanted)?.remove(&fdid) {
            return self.read_ekey(&ekey);
        }
        if preferred.is_some() {
            return Err(WowReadError::MissingFile(format!(
                "FileDataID {fdid} is not in the local archives"
            )));
        }
        Err(WowReadError::MissingFile(format!(
            "FileDataID {fdid} is not in the root or the encoding file"
        )))
    }

    /// Decodes the encoding file the first time it is needed.
    ///
    /// # Returns
    ///
    /// `Ok(())` when the encoding file is loaded.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::Format`] when the build config has no encoding key, and the read and parse errors.
    fn ensure_encoding(&mut self) -> Result<()> {
        if self.encoding.is_some() {
            return Ok(());
        }
        let ekey = self
            .config
            .get_keys("encoding")?
            .get(1)
            .copied()
            .ok_or_else(|| format_error("build config 'encoding' has no encoding key"))?;
        let bytes = self.read_ekey(&ekey)?;
        self.encoding = Some(EncodingFile::parse(bytes)?);
        Ok(())
    }

    /// Decodes the root file the first time it is needed.
    ///
    /// # Returns
    ///
    /// `Ok(())` when the root file is loaded.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::MissingFile`] when the root content key is not in the encoding file, and the read and
    /// parse errors.
    fn ensure_root(&mut self) -> Result<()> {
        if self.root.is_some() {
            return Ok(());
        }
        self.ensure_encoding()?;
        let root_content_key = self.config.first_key("root")?;
        let root_encoding_key = self
            .lookup_ekeys([root_content_key])?
            .remove(&root_content_key)
            .ok_or_else(|| {
                WowReadError::MissingFile(
                    "the root content key is not in the encoding file".to_owned(),
                )
            })?;
        let bytes = self.read_ekey(&root_encoding_key)?;
        self.root = Some(RootFile::parse(bytes)?);
        Ok(())
    }

    /// Looks up encoding keys in the loaded encoding file.
    ///
    /// # Arguments
    ///
    /// * `ckeys` - Content keys to look up.
    ///
    /// # Returns
    ///
    /// The encoding key of each content key that exists.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::MissingFile`] when the encoding file is not loaded yet, and the page errors of
    /// [`EncodingFile::lookup_many`].
    fn lookup_ekeys(&self, ckeys: impl IntoIterator<Item = Key>) -> Result<HashMap<Key, Key>> {
        match self.encoding.as_ref() {
            Some(encoding) => encoding.lookup_many(ckeys),
            None => Err(WowReadError::MissingFile(
                "the encoding file is not loaded".to_owned(),
            )),
        }
    }
}

/// Formats bytes as lowercase hexadecimal text, for error messages.
///
/// # Arguments
///
/// * `bytes` - The bytes to format.
///
/// # Returns
///
/// Two lowercase hex digits per byte.
fn to_hex(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}
