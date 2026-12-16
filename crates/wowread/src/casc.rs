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
use crate::blte::{decode_blte, decode_blte_zero_encrypted};
use crate::build_info::BuildConfig;
use crate::encoding::EncodingFile;
use crate::error::{Result, WowReadError, format_error};
use crate::index::LocalIndex;
use crate::root::RootFile;
use crate::world_frame::FileKey;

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
    local_ckey_by_fdid: HashMap<u32, Key>,
    missing_local_fdids: HashSet<u32>,
}

/// Decoded bytes of one file and the content key of the variant read.
#[derive(Debug, Clone, PartialEq)]
pub struct KeyedFile {
    /// The decoded file bytes.
    pub bytes: Vec<u8>,
    /// The file's `FileDataID` and the root content key of the variant that was decoded.
    pub key: FileKey,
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
            local_ckey_by_fdid: HashMap::new(),
            missing_local_fdids: HashSet::new(),
        }
    }

    /// Reads the raw BLTE bytes of an encoding key from the local archives.
    ///
    /// # Arguments
    ///
    /// * `ekey` - The encoding key to locate and read.
    ///
    /// # Returns
    ///
    /// The raw BLTE stream bytes from the archive.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::MissingFile`] when the key is not in the local indices, and the archive errors of
    /// [`ArchiveReader::read`].
    fn read_raw_ekey(&mut self, ekey: &Key) -> Result<Vec<u8>> {
        let location = self.index.find(ekey).ok_or_else(|| {
            WowReadError::MissingFile(format!(
                "encoding key {} is not in the local indices",
                to_hex(ekey)
            ))
        })?;
        self.archives.read(location)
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
        let raw = self.read_raw_ekey(ekey)?;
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
                    .filter_map(|ckey| self.ekey_by_ckey.get(ckey).map(|ekey| (*ckey, *ekey)))
                    .find(|(_, ekey)| self.index.find(ekey).is_some());
                match matched {
                    Some((ckey, ekey)) => {
                        self.local_ekey_by_fdid.insert(fdid, ekey);
                        self.local_ckey_by_fdid.insert(fdid, ckey);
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
        let Some((_, ekey)) = self.resolve_variant(fdid)? else {
            return Err(self.unresolved_error(fdid)?);
        };
        self.read_ekey(&ekey)
    }

    /// Returns the decoded content of one `FileDataID`, replacing encrypted blocks of a chunk table with zero bytes.
    ///
    /// Picks the variant exactly as [`CascStorage::read_fdid`] does.
    ///
    /// # Arguments
    ///
    /// * `fdid` - The `FileDataID` to read.
    ///
    /// # Returns
    ///
    /// The decoded file bytes, with each encrypted block of a chunk table zero-filled to its logical size.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::MissingFile`] when no variant resolves or none is installed locally, the archive errors
    /// of [`ArchiveReader::read`], and the BLTE errors of [`decode_blte_zero_encrypted`].
    pub fn read_fdid_zero_encrypted(&mut self, fdid: u32) -> Result<Vec<u8>> {
        let Some((_, ekey)) = self.resolve_variant(fdid)? else {
            return Err(self.unresolved_error(fdid)?);
        };
        let raw = self.read_raw_ekey(&ekey)?;
        decode_blte_zero_encrypted(&raw)
    }

    /// Returns the decoded content of one `FileDataID` and the content key of the variant it decoded.
    ///
    /// Picks the variant exactly as [`CascStorage::read_fdid`] does.
    ///
    /// # Arguments
    ///
    /// * `fdid` - The `FileDataID` to read.
    ///
    /// # Returns
    ///
    /// The bytes and the file key (`FileDataID` and root content key).
    ///
    /// # Errors
    ///
    /// The errors of [`CascStorage::read_fdid`]: [`WowReadError::MissingFile`], [`WowReadError::EncryptedBlock`],
    /// [`WowReadError::Format`] and [`WowReadError::Source`].
    pub fn read_fdid_keyed(&mut self, fdid: u32) -> Result<KeyedFile> {
        let Some((content_key, ekey)) = self.resolve_variant(fdid)? else {
            return Err(self.unresolved_error(fdid)?);
        };
        let bytes = self.read_ekey(&ekey)?;
        let key = FileKey {
            file_id: fdid,
            content_key,
        };
        Ok(KeyedFile { bytes, key })
    }

    /// Gives the content key of the variant that [`CascStorage::read_fdid`] would decode, without decoding any file.
    ///
    /// The best-locale variant is used when its encoding key is in the local indices, else the first locally installed
    /// variant. IDs with no local variant are left out.
    ///
    /// # Arguments
    ///
    /// * `fdids` - The `FileDataIDs` to resolve.
    ///
    /// # Returns
    ///
    /// The content key of each `FileDataID` that has a local variant.
    ///
    /// # Errors
    ///
    /// Returns the errors of reading and parsing the root and encoding files.
    pub fn content_keys(&mut self, fdids: &HashSet<u32>) -> Result<HashMap<u32, Key>> {
        let variants = self.resolve_variants(fdids)?;
        let keys = variants
            .into_iter()
            .map(|(fdid, (content_key, _))| (fdid, content_key))
            .collect();
        Ok(keys)
    }

    /// Resolves the variant of one `FileDataID`.
    ///
    /// # Arguments
    ///
    /// * `fdid` - The `FileDataID`.
    ///
    /// # Returns
    ///
    /// `(content key, encoding key)` of the variant to decode, or `None` when no variant is installed locally.
    ///
    /// # Errors
    ///
    /// Returns the errors of reading and parsing the root and encoding files.
    fn resolve_variant(&mut self, fdid: u32) -> Result<Option<(Key, Key)>> {
        let wanted = HashSet::from([fdid]);
        let found = self.resolve_variants(&wanted)?.remove(&fdid);
        Ok(found)
    }

    /// Resolves the variants of many `FileDataIDs` with one pass over the root file.
    ///
    /// # Arguments
    ///
    /// * `fdids` - The `FileDataIDs`.
    ///
    /// # Returns
    ///
    /// `(content key, encoding key)` per `FileDataID` that has a local variant.
    ///
    /// # Errors
    ///
    /// Returns the errors of reading and parsing the root and encoding files.
    fn resolve_variants(&mut self, fdids: &HashSet<u32>) -> Result<HashMap<u32, (Key, Key)>> {
        let preferred = self.locate_fdids(fdids)?;
        let mut variants = HashMap::new();
        let mut fallback = HashSet::new();
        for fdid in fdids {
            let installed = preferred
                .get(fdid)
                .filter(|ekey| self.index.find(ekey.as_slice()).is_some());
            let ckey = self.ckey_by_fdid.get(fdid);
            match (installed, ckey) {
                (Some(ekey), Some(ckey)) => {
                    variants.insert(*fdid, (*ckey, *ekey));
                }
                _ => {
                    fallback.insert(*fdid);
                }
            }
        }
        let local = self.locate_local_fdids(&fallback)?;
        for (fdid, ekey) in local {
            if let Some(ckey) = self.local_ckey_by_fdid.get(&fdid) {
                variants.insert(fdid, (*ckey, ekey));
            }
        }
        Ok(variants)
    }

    /// Builds the error of a `FileDataID` that has no local variant.
    ///
    /// # Arguments
    ///
    /// * `fdid` - The `FileDataID`.
    ///
    /// # Returns
    ///
    /// [`WowReadError::MissingFile`], worded by whether the root and encoding files know the ID.
    ///
    /// # Errors
    ///
    /// Returns the errors of reading and parsing the root and encoding files.
    fn unresolved_error(&mut self, fdid: u32) -> Result<WowReadError> {
        let wanted = HashSet::from([fdid]);
        let is_known = self.locate_fdids(&wanted)?.contains_key(&fdid);
        let message = if is_known {
            format!("FileDataID {fdid} is not in the local archives")
        } else {
            format!("FileDataID {fdid} is not in the root or the encoding file")
        };
        Ok(WowReadError::MissingFile(message))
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

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::build_info::parse_build_config;

    /// Archive opener over one in-memory `data.000`.
    struct MemoryOpener {
        data: Vec<u8>,
    }

    impl ArchiveOpener for MemoryOpener {
        type Reader = Cursor<Vec<u8>>;

        fn open(&mut self, _archive: u32) -> Result<Self::Reader> {
            Ok(Cursor::new(self.data.clone()))
        }
    }

    fn key(byte: u8) -> Key {
        [byte; 16]
    }

    fn hex(key: &Key) -> String {
        key.iter().fold(String::new(), |mut text, byte| {
            let _ = write!(text, "{byte:02x}");
            text
        })
    }

    fn blte_n(bytes: &[u8]) -> Vec<u8> {
        let mut stream = b"BLTE".to_vec();
        stream.extend_from_slice(&0u32.to_be_bytes());
        stream.push(b'N');
        stream.extend_from_slice(bytes);
        stream
    }

    /// Builds a chunk-table BLTE stream with one plain (`N`) block and one encrypted (`E`) block.
    fn blte_chunk_table_n_e(plain: &[u8], encrypted_logical: u32) -> Vec<u8> {
        let header_size = 8_u32 + 4 + 24 * 2;
        let plain_raw = u32::try_from(plain.len() + 1).unwrap();
        let plain_logical = u32::try_from(plain.len()).unwrap();
        let encrypted_block = b"Ecipher";
        let encrypted_raw = u32::try_from(encrypted_block.len()).unwrap();
        let mut stream = b"BLTE".to_vec();
        stream.extend_from_slice(&header_size.to_be_bytes());
        stream.push(0x0F);
        stream.extend_from_slice(&2u32.to_be_bytes()[1..4]);
        stream.extend_from_slice(&plain_raw.to_be_bytes());
        stream.extend_from_slice(&plain_logical.to_be_bytes());
        stream.extend_from_slice(&[0u8; 16]);
        stream.extend_from_slice(&encrypted_raw.to_be_bytes());
        stream.extend_from_slice(&encrypted_logical.to_be_bytes());
        stream.extend_from_slice(&[0u8; 16]);
        stream.push(b'N');
        stream.extend_from_slice(plain);
        stream.extend_from_slice(encrypted_block);
        stream
    }

    /// Encoding file with one 1 KiB page that holds every `(content key, encoding key)` pair.
    fn encoding_file(pairs: &[(Key, Key)]) -> Vec<u8> {
        let mut sorted = pairs.to_vec();
        sorted.sort_unstable();
        let mut data = vec![b'E', b'N', 1, 16, 16];
        data.extend_from_slice(&1u16.to_be_bytes());
        data.extend_from_slice(&[0, 0]);
        data.extend_from_slice(&1u32.to_be_bytes());
        data.extend_from_slice(&[0, 0, 0, 0, 0]);
        data.extend_from_slice(&0u32.to_be_bytes());
        assert_eq!(data.len(), 0x16);
        data.extend_from_slice(&sorted[0].0);
        data.extend_from_slice(&[0; 16]);
        let mut page = Vec::new();
        for (ckey, ekey) in &sorted {
            page.push(1);
            page.extend_from_slice(&[0; 5]);
            page.extend_from_slice(ckey);
            page.extend_from_slice(ekey);
        }
        page.resize(1024, 0);
        data.extend_from_slice(&page);
        data
    }

    /// Root file (version 1) with one block per `(locale flags, records)` entry; records are `(fdid, ckey)`.
    fn root_file(blocks: &[(u32, Vec<(u32, Key)>)]) -> Vec<u8> {
        let total: usize = blocks.iter().map(|(_, records)| records.len()).sum();
        let total = u32::try_from(total).unwrap();
        let mut data = b"MFST".to_vec();
        data.extend_from_slice(&20u32.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&total.to_le_bytes());
        data.extend_from_slice(&total.to_le_bytes());
        for (locale, records) in blocks {
            data.extend_from_slice(&u32::try_from(records.len()).unwrap().to_le_bytes());
            data.extend_from_slice(&0u32.to_le_bytes());
            data.extend_from_slice(&locale.to_le_bytes());
            let mut previous = -1i64;
            for (fdid, _) in records {
                let delta = i64::from(*fdid) - previous - 1;
                data.extend_from_slice(&i32::try_from(delta).unwrap().to_le_bytes());
                previous = i64::from(*fdid);
            }
            for (_, ckey) in records {
                data.extend_from_slice(ckey);
            }
            data.extend_from_slice(&vec![0u8; 8 * records.len()]);
        }
        data
    }

    /// Storage whose files are: fdid 100 with an installed best-locale variant, 200 with an uninstalled best-locale
    /// variant and an installed lower-rank one, 300 in the root only, 400 with an uninstalled variant only, 500 with
    /// two installed variants, and 600 with an installed chunk-table stream containing an encrypted block.
    fn fixture() -> CascStorage<MemoryOpener> {
        let root = root_file(&[
            (
                crate::root::LOCALE_ALL,
                vec![
                    (100, key(0x10)),
                    (200, key(0x20)),
                    (300, key(0x50)),
                    (400, key(0x40)),
                    (500, key(0x60)),
                    (600, key(0x80)),
                ],
            ),
            (
                crate::root::LOCALE_ENUS,
                vec![(200, key(0x30)), (500, key(0x70))],
            ),
        ]);
        let encoding = encoding_file(&[
            (key(0xA0), key(0xA1)),
            (key(0x10), key(0x11)),
            (key(0x20), key(0x21)),
            (key(0x30), key(0x31)),
            (key(0x40), key(0x41)),
            (key(0x60), key(0x61)),
            (key(0x70), key(0x71)),
            (key(0x80), key(0x81)),
        ]);
        let stored: Vec<(Key, Vec<u8>)> = vec![
            (key(0xA1), blte_n(&root)),
            (key(0xB1), blte_n(&encoding)),
            (key(0x11), blte_n(b"best")),
            (key(0x31), blte_n(b"fallback")),
            (key(0x61), blte_n(b"rank0")),
            (key(0x71), blte_n(b"rank1")),
            (key(0x81), blte_chunk_table_n_e(b"head", 5)),
        ];
        let mut archive = Vec::new();
        let mut entries: Vec<Vec<u8>> = Vec::new();
        for (ekey, blte) in &stored {
            let mut entry = ekey[..9].to_vec();
            entry.extend_from_slice(&(archive.len() as u64).to_be_bytes()[3..]);
            entry.extend_from_slice(&u32::try_from(blte.len()).unwrap().to_le_bytes());
            entries.push(entry);
            archive.extend_from_slice(blte);
        }
        entries.sort();
        let index = LocalIndex::new(vec![entries.concat()]);
        let config = format!(
            "root = {}\nencoding = {} {}\n",
            hex(&key(0xA0)),
            hex(&key(0xB0)),
            hex(&key(0xB1))
        );
        let config = parse_build_config(&config).unwrap();
        CascStorage::new(
            index,
            ArchiveReader::new(MemoryOpener { data: archive }),
            config,
        )
    }

    fn missing_text(error: WowReadError) -> String {
        match error {
            WowReadError::MissingFile(text) => text,
            other => panic!("expected MissingFile, got {other:?}"),
        }
    }

    #[test]
    fn read_fdid_prefers_the_installed_best_locale_then_any_local_variant() {
        let mut storage = fixture();
        assert_eq!(storage.read_fdid(100).unwrap(), b"best");
        assert_eq!(storage.read_fdid(200).unwrap(), b"fallback");
    }

    #[test]
    fn the_best_locale_wins_when_two_variants_are_installed() {
        let mut storage = fixture();
        assert_eq!(storage.read_fdid(500).unwrap(), b"rank0");
        let keyed = storage.read_fdid_keyed(500).unwrap();
        assert_eq!(keyed.bytes, b"rank0");
        assert_eq!(keyed.key.content_key, key(0x60));
        let keys = storage.content_keys(&HashSet::from([500])).unwrap();
        assert_eq!(keys[&500], key(0x60));
    }

    #[test]
    fn read_fdid_keeps_its_two_missing_file_texts() {
        let mut storage = fixture();
        let not_local = missing_text(storage.read_fdid(400).unwrap_err());
        assert_eq!(not_local, "FileDataID 400 is not in the local archives");
        for fdid in [300, 999] {
            let unknown = missing_text(storage.read_fdid(fdid).unwrap_err());
            assert_eq!(
                unknown,
                format!("FileDataID {fdid} is not in the root or the encoding file")
            );
        }
    }

    #[test]
    fn keyed_read_returns_the_content_key_that_content_keys_reports() {
        let mut storage = fixture();
        let wanted = HashSet::from([100, 200, 300, 400, 999]);
        let keys = storage.content_keys(&wanted).unwrap();
        assert_eq!(keys.len(), 2);
        for (fdid, expected_bytes, expected_ckey) in [
            (100, &b"best"[..], key(0x10)),
            (200, &b"fallback"[..], key(0x30)),
        ] {
            let keyed = storage.read_fdid_keyed(fdid).unwrap();
            assert_eq!(keyed.bytes, expected_bytes);
            assert_eq!(keyed.key.file_id, fdid);
            assert_eq!(keyed.key.content_key, expected_ckey);
            assert_eq!(keys[&fdid], keyed.key.content_key);
        }
    }

    #[test]
    fn keyed_read_fails_like_read_fdid() {
        let mut storage = fixture();
        let error = storage.read_fdid_keyed(400).unwrap_err();
        assert_eq!(
            missing_text(error),
            "FileDataID 400 is not in the local archives"
        );
    }

    #[test]
    fn read_fdid_zero_encrypted_zero_fills_encrypted_blocks_while_read_fdid_errors() {
        let mut storage = fixture();
        let decoded = storage.read_fdid_zero_encrypted(600).unwrap();
        assert_eq!(decoded, b"head\0\0\0\0\0");

        let err = storage.read_fdid(600).unwrap_err();
        assert!(matches!(err, WowReadError::EncryptedBlock { index: 1 }));
    }

    #[test]
    fn read_fdid_zero_encrypted_keeps_both_missing_file_texts() {
        let mut storage = fixture();
        let not_local = missing_text(storage.read_fdid_zero_encrypted(400).unwrap_err());
        assert_eq!(not_local, "FileDataID 400 is not in the local archives");
        for fdid in [300, 999] {
            let unknown = missing_text(storage.read_fdid_zero_encrypted(fdid).unwrap_err());
            assert_eq!(
                unknown,
                format!("FileDataID {fdid} is not in the root or the encoding file")
            );
        }
    }
}
