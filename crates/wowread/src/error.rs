//! Error type shared by every reader in `wowread`.

use thiserror::Error;

/// Result alias used by every reader in `wowread`.
pub type Result<T, E = WowReadError> = std::result::Result<T, E>;

/// Error returned by every reader in `wowread`.
///
/// The crate never logs. Callers decide how to report each variant.
#[derive(Debug, Error)]
pub enum WowReadError {
    /// The bytes do not follow the documented layout (truncated, wrong magic, inconsistent sizes).
    #[error("format error: {0}")]
    Format(String),
    /// A key, `FileDataID` or path cannot be resolved in the local storage.
    #[error("missing file: {0}")]
    MissingFile(String),
    /// A BLTE block uses mode `E` (encrypted). Callers usually log a warning and skip the file.
    #[error("BLTE block {index} is encrypted (mode E)")]
    EncryptedBlock {
        /// Zero-based index of the block inside its BLTE stream.
        index: usize,
    },
    /// A BLTE block uses a mode this crate does not implement (LZ4 `4` or recursive `F`).
    #[error("BLTE block {index} uses unsupported mode {mode:?}")]
    UnsupportedBlock {
        /// Zero-based index of the block inside its BLTE stream.
        index: usize,
        /// The mode byte as a character.
        mode: char,
    },
    /// A parser refused an input whose declared size exceeds a [`crate::limits::ParseLimits`] bound.
    #[error("limit exceeded: {what} is {value}, the limit is {limit}")]
    LimitExceeded {
        /// Name of the quantity that went over its bound, for example `"wmo groups"`.
        what: &'static str,
        /// The declared value.
        value: u64,
        /// The bound that the value exceeds.
        limit: u64,
    },
    /// A client table could not be decoded; the payload lists every problem found.
    #[error("table error: {0}")]
    Table(#[from] crate::wdc5::Wdc5Errors),
    /// A caller-supplied byte source failed while delivering bytes.
    #[error("byte source failed: {0}")]
    Source(#[from] std::io::Error),
}

/// Builds a [`WowReadError::Format`] from any message.
///
/// # Arguments
///
/// * `message` - Description of the malformed input.
///
/// # Returns
///
/// The error value, ready to be returned with `Err(...)`.
pub(crate) fn format_error(message: impl Into<String>) -> WowReadError {
    WowReadError::Format(message.into())
}

/// Reads a big-endian `u32` at `at`, failing with a format error when the slice is too short.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first byte of the integer.
///
/// # Returns
///
/// The decoded integer.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when fewer than four bytes are available at `at`.
pub(crate) fn be_u32_at(data: &[u8], at: usize) -> Result<u32> {
    let bytes = data
        .get(at..at + 4)
        .ok_or_else(|| format_error(format!("need 4 bytes at offset {at}, have {}", data.len())))?;
    Ok(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Reads a little-endian `u32` at `at`, failing with a format error when the slice is too short.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first byte of the integer.
///
/// # Returns
///
/// The decoded integer.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when fewer than four bytes are available at `at`.
pub(crate) fn le_u32_at(data: &[u8], at: usize) -> Result<u32> {
    let bytes = data
        .get(at..at + 4)
        .ok_or_else(|| format_error(format!("need 4 bytes at offset {at}, have {}", data.len())))?;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

#[cfg(test)]
mod tests {
    use super::WowReadError;

    #[test]
    fn limit_exceeded_displays_what_value_and_limit() {
        let error = WowReadError::LimitExceeded {
            what: "wmo groups",
            value: 5000,
            limit: 4096,
        };
        let text = error.to_string();
        assert!(text.contains("wmo groups"));
        assert!(text.contains("5000"));
        assert!(text.contains("4096"));
    }
}
