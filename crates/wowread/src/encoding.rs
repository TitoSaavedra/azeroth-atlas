//! Encoding file (`EN`): maps content keys (MD5 of the decoded file) to encoding keys (MD5 of the stored BLTE).
//!
//! The file is stored under its encoding key and named by the build config as `encoding = <ckey> <ekey>`. Layout
//! (big-endian): a 0x16-byte header, the `ESpec` string block, the `CKey` page index (one 0x20-byte entry per page: first
//! key and page MD5), then the `CKey` pages. Pages are fixed size and hold variable-length entries, ended by a zero key
//! count. The `EKey` page table is not used.

use std::collections::HashMap;

use crate::error::{Result, format_error};
use crate::{KEY_LEN, Key};

const HEADER_LEN: usize = 0x16;
const INDEX_ENTRY_LEN: usize = 0x20;
const CKEY_ENTRY_FIXED: usize = 0x16;

/// A parsed encoding file that owns its bytes.
#[derive(Debug, Clone)]
pub struct EncodingFile {
    data: Vec<u8>,
    page_size: usize,
    pages_start: usize,
    first_keys: Vec<Key>,
}

impl EncodingFile {
    /// Parses the header and the page index of an encoding file.
    ///
    /// # Arguments
    ///
    /// * `data` - The decoded encoding file.
    ///
    /// # Returns
    ///
    /// The parsed file, ready for lookups.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] for a wrong magic, an unsupported version, key sizes other than 16 bytes,
    /// or a page table that runs past the end of the file.
    pub fn parse(data: Vec<u8>) -> Result<Self> {
        if data.len() < HEADER_LEN || &data[..2] != b"EN" {
            return Err(format_error(
                "encoding file does not start with the EN magic",
            ));
        }
        if data[2] != 1 {
            return Err(format_error(format!(
                "unsupported encoding version {}",
                data[2]
            )));
        }
        if usize::from(data[3]) != KEY_LEN || usize::from(data[4]) != KEY_LEN {
            return Err(format_error(
                "encoding file uses key sizes other than 16 bytes",
            ));
        }
        let page_size = usize::from(u16::from_be_bytes([data[5], data[6]])) * 1024;
        let page_count = u32::from_be_bytes([data[9], data[10], data[11], data[12]]) as usize;
        let espec_len =
            u32::from_be_bytes([data[0x12], data[0x13], data[0x14], data[0x15]]) as usize;

        let index_start = HEADER_LEN + espec_len;
        let pages_start = index_start + page_count * INDEX_ENTRY_LEN;
        let pages_end = pages_start + page_count * page_size;
        if pages_end > data.len() {
            return Err(format_error(
                "encoding file is truncated before the end of the CKey page table",
            ));
        }
        let mut first_keys = Vec::with_capacity(page_count);
        for page in 0..page_count {
            let start = index_start + page * INDEX_ENTRY_LEN;
            let key: Key = data[start..start + KEY_LEN]
                .try_into()
                .map_err(|_| format_error("encoding page index entry is truncated"))?;
            first_keys.push(key);
        }
        Ok(Self {
            data,
            page_size,
            pages_start,
            first_keys,
        })
    }

    /// Maps content keys to their first encoding key.
    ///
    /// Keys are grouped by page, so each page is scanned at most once however many keys are asked for.
    ///
    /// # Arguments
    ///
    /// * `ckeys` - Content keys to look up.
    ///
    /// # Returns
    ///
    /// The encoding key of each content key that exists. Missing keys are left out.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when a page holds an entry that runs past the end of the page.
    pub fn lookup_many(&self, ckeys: impl IntoIterator<Item = Key>) -> Result<HashMap<Key, Key>> {
        let mut wanted_by_page: HashMap<usize, Vec<Key>> = HashMap::new();
        for ckey in ckeys {
            if let Some(page) = self.page_for(&ckey) {
                wanted_by_page.entry(page).or_default().push(ckey);
            }
        }
        let mut found = HashMap::new();
        for (page, wanted) in wanted_by_page {
            self.scan_page(page, &wanted, &mut found)?;
        }
        Ok(found)
    }

    /// Maps one content key to its first encoding key.
    ///
    /// # Arguments
    ///
    /// * `ckey` - The content key to look up.
    ///
    /// # Returns
    ///
    /// The encoding key, or `None` when the content key is not in the file.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when the page holding the key is malformed.
    pub fn lookup(&self, ckey: &Key) -> Result<Option<Key>> {
        Ok(self.lookup_many([*ckey])?.remove(ckey))
    }

    /// Finds the page that could hold a content key: the last page whose first key is not greater than it.
    ///
    /// # Arguments
    ///
    /// * `ckey` - The content key.
    ///
    /// # Returns
    ///
    /// The page index, or `None` when the key sorts before every page.
    fn page_for(&self, ckey: &Key) -> Option<usize> {
        let position = self.first_keys.partition_point(|first| first <= ckey);
        position.checked_sub(1)
    }

    /// Scans one page for the wanted content keys and records their encoding keys.
    ///
    /// # Arguments
    ///
    /// * `page` - Index of the page to scan.
    /// * `wanted` - Content keys expected on this page.
    /// * `found` - Map receiving each content key and its encoding key.
    ///
    /// # Returns
    ///
    /// `Ok(())` once the page is scanned.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when an entry runs past the end of the page.
    fn scan_page(&self, page: usize, wanted: &[Key], found: &mut HashMap<Key, Key>) -> Result<()> {
        let start = self.pages_start + page * self.page_size;
        let end = start + self.page_size;
        let mut position = start;
        while position + CKEY_ENTRY_FIXED <= end {
            let key_count = usize::from(self.data[position]);
            if key_count == 0 {
                break;
            }
            let entry_len = CKEY_ENTRY_FIXED + key_count * KEY_LEN;
            if position + entry_len > end {
                return Err(format_error(format!(
                    "encoding page {page} has an entry that runs past the page"
                )));
            }
            let ckey_start = position + 6;
            let ckey: Key = self.data[ckey_start..ckey_start + KEY_LEN]
                .try_into()
                .map_err(|_| format_error("encoding entry is truncated"))?;
            if wanted.contains(&ckey) && !found.contains_key(&ckey) {
                let ekey_start = position + CKEY_ENTRY_FIXED;
                let ekey: Key = self.data[ekey_start..ekey_start + KEY_LEN]
                    .try_into()
                    .map_err(|_| format_error("encoding entry is truncated"))?;
                found.insert(ckey, ekey);
            }
            position += entry_len;
        }
        Ok(())
    }
}
