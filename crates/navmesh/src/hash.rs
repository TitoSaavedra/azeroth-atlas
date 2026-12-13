//! Hashes: SHA-256 helpers, FNV-1a 64 and the bake input hash.

use sha2::{Digest, Sha256};

/// Version of the bake code; bump it when a bake change alters its output.
pub const BAKE_CODE_VERSION: u32 = 1;

/// SHA-256 of `bytes`.
#[must_use]
pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(bytes);
    digest.into()
}

/// Lower-case hexadecimal text of `bytes`.
#[must_use]
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    out
}

/// The first 8 bytes of `digest` as 16 hexadecimal characters.
#[must_use]
pub fn hex16(digest: &[u8; 32]) -> String {
    hex(&digest[..8])
}

/// FNV-1a 64 (offset basis `0xcbf29ce484222325`, prime `0x100000001b3`).
#[must_use]
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// The canonical link record hashed into the input hash and written to the index.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct LinkRecord {
    /// Link id.
    pub link_id: u32,
    /// Geometry hash as 16 ASCII characters.
    pub geometry_hash: String,
}

/// Everything the bake of one ADT reads, as hashed by [`input_hash`].
#[derive(Clone, Copy, Debug)]
pub struct InputHashParts<'a> {
    /// Version of the `.wnav` format.
    pub wnav_version: u16,
    /// Version of the `.wwlk` format.
    pub wwlk_version: u16,
    /// Hash of the bake settings.
    pub settings_hash: u64,
    /// Version of the bake code.
    pub bake_code_version: u32,
    /// Version of the collision rules.
    pub collision_rules_version: u32,
    /// Input files of the ADT's request as `(file_id, content_key)`, sorted by file id.
    pub input_files: &'a [(u32, [u8; 16])],
    /// Canonical link records with an end in the bordered box, sorted by link id.
    pub links: &'a [LinkRecord],
}

/// Converts a length to the `u32` of the canonical bytes, saturating.
fn count(len: usize) -> u32 {
    u32::try_from(len).unwrap_or(u32::MAX)
}

/// First 16 bytes of SHA-256 over the canonical bytes of `parts`. Never fails.
///
/// The canonical bytes are little-endian: the two versions, the settings hash, the code version, the rules
/// version, then the count and `(file_id, key)` pairs, then the count and `(link_id, geometry_hash)` records.
/// A geometry hash is cut or zero-padded to 16 bytes. Copies of the inputs are sorted, so the order of the
/// caller does not change the result.
#[must_use]
pub fn input_hash(parts: &InputHashParts<'_>) -> [u8; 16] {
    let mut files = parts.input_files.to_vec();
    files.sort_unstable();
    let mut links = parts.links.to_vec();
    links.sort();

    let mut bytes = Vec::new();
    bytes.extend_from_slice(&parts.wnav_version.to_le_bytes());
    bytes.extend_from_slice(&parts.wwlk_version.to_le_bytes());
    bytes.extend_from_slice(&parts.settings_hash.to_le_bytes());
    bytes.extend_from_slice(&parts.bake_code_version.to_le_bytes());
    bytes.extend_from_slice(&parts.collision_rules_version.to_le_bytes());
    bytes.extend_from_slice(&count(files.len()).to_le_bytes());
    for (file_id, key) in &files {
        bytes.extend_from_slice(&file_id.to_le_bytes());
        bytes.extend_from_slice(key);
    }
    bytes.extend_from_slice(&count(links.len()).to_le_bytes());
    for link in &links {
        bytes.extend_from_slice(&link.link_id.to_le_bytes());
        let mut geometry = [0u8; 16];
        for (slot, byte) in geometry.iter_mut().zip(link.geometry_hash.bytes()) {
            *slot = byte;
        }
        bytes.extend_from_slice(&geometry);
    }

    let digest = sha256(&bytes);
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}
