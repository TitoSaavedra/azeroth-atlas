//! IFF-style chunks used by WDT and ADT files.
//!
//! Each chunk is a four-byte ID followed by a `u32` little-endian payload size. IDs are stored reversed on disk
//! (`MAID` is written as `DIAM`); [`iter_chunks`] returns them in their readable order.

use crate::error::{Result, format_error, le_u32_at};

/// Size in bytes of a chunk header (four-byte ID plus `u32` size).
pub const CHUNK_HEADER_LEN: usize = 8;

/// One chunk of an IFF-style file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Chunk<'a> {
    /// Chunk ID in readable order, for example `*b"MAID"`.
    pub id: [u8; 4],
    /// Payload bytes, without the chunk header.
    pub payload: &'a [u8],
}

/// Splits a file into its top-level chunks, in file order.
///
/// # Arguments
///
/// * `data` - The complete file bytes.
///
/// # Returns
///
/// Every top-level chunk, with its ID reversed back to readable order.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a header is truncated or a payload runs past the end of the file.
pub fn iter_chunks(data: &[u8]) -> Result<Vec<Chunk<'_>>> {
    let mut chunks = Vec::new();
    let mut position = 0usize;
    while position < data.len() {
        let header_end = position + CHUNK_HEADER_LEN;
        if header_end > data.len() {
            return Err(format_error("chunk header is truncated"));
        }
        let size = le_u32_at(data, position + 4)? as usize;
        let start = header_end;
        let end = start
            .checked_add(size)
            .filter(|end| *end <= data.len())
            .ok_or_else(|| format_error("chunk runs past the end of the file"))?;
        let raw = &data[position..position + 4];
        chunks.push(Chunk {
            id: [raw[3], raw[2], raw[1], raw[0]],
            payload: &data[start..end],
        });
        position = end;
    }
    Ok(chunks)
}

/// Returns the payload of the first chunk with `id`, or `None` when the file has no such chunk.
///
/// # Arguments
///
/// * `data` - The complete file bytes.
/// * `id` - The readable chunk ID to look for, for example `b"MCNK"`.
///
/// # Returns
///
/// The payload slice, or `None` when no chunk matches.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk layout itself is malformed.
pub fn find_chunk<'a>(data: &'a [u8], id: &[u8; 4]) -> Result<Option<&'a [u8]>> {
    Ok(iter_chunks(data)?
        .into_iter()
        .find(|chunk| &chunk.id == id)
        .map(|chunk| chunk.payload))
}
