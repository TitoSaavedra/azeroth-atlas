//! BLTE container decoding.
//!
//! Layout (big-endian integers):
//! - `BLTE` magic, then a `u32` header size. A header size of 0 means one block that runs to the end of the stream.
//! - Otherwise the chunk table follows: a `u8` table format (`0x0F`), a `u24` block count, and per block a `u32` raw
//!   size (includes the mode byte), a `u32` logical size and a 16-byte checksum. The header size equals
//!   `8 + 4 + 24 * block_count`, and the blocks start right after the header.
//! - Each block starts with a mode byte: `N` plain, `Z` zlib, `E` encrypted, `F` recursive, `4` LZ4.
//!
//! Only `N` and `Z` are decoded. `E` yields [`WowReadError::EncryptedBlock`]; `4` and `F` yield
//! [`WowReadError::UnsupportedBlock`].

use std::io::Read;

use flate2::read::ZlibDecoder;

use crate::error::{Result, WowReadError, be_u32_at, format_error};

/// Magic bytes that open every BLTE stream.
pub const BLTE_MAGIC: &[u8; 4] = b"BLTE";

const TABLE_FORMAT: u8 = 0x0F;
const BLOCK_ENTRY_SIZE: usize = 24;
const FIXED_HEADER: usize = 8;
const CHUNK_TABLE_PREFIX: usize = 4;

/// Decodes a whole BLTE stream into one buffer.
///
/// # Arguments
///
/// * `data` - The complete BLTE stream, starting with the `BLTE` magic.
///
/// # Returns
///
/// The concatenated decoded payload of every block, in order.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] for a bad magic, an inconsistent chunk table, a truncated block, a block whose
/// decoded size differs from its logical size, or invalid zlib data. Returns [`WowReadError::EncryptedBlock`] for mode
/// `E` and [`WowReadError::UnsupportedBlock`] for modes `4` and `F`.
pub fn decode_blte(data: &[u8]) -> Result<Vec<u8>> {
    if data.len() < FIXED_HEADER || &data[..4] != BLTE_MAGIC {
        return Err(format_error("stream does not start with the BLTE magic"));
    }
    let header_size = be_u32_at(data, 4)? as usize;
    if header_size == 0 {
        return decode_block(&data[FIXED_HEADER..], 0);
    }
    if header_size < FIXED_HEADER + CHUNK_TABLE_PREFIX || header_size > data.len() {
        return Err(format_error(format!(
            "BLTE header size {header_size} is out of range"
        )));
    }
    if data[FIXED_HEADER] != TABLE_FORMAT {
        return Err(format_error(format!(
            "unsupported BLTE table format 0x{:02x}",
            data[FIXED_HEADER]
        )));
    }
    let block_count =
        (usize::from(data[9]) << 16) | (usize::from(data[10]) << 8) | usize::from(data[11]);
    let table_bytes = FIXED_HEADER + CHUNK_TABLE_PREFIX + BLOCK_ENTRY_SIZE * block_count;
    if block_count == 0 || table_bytes != header_size {
        return Err(format_error(
            "BLTE chunk table does not match the header size",
        ));
    }

    let mut out = Vec::new();
    let mut position = header_size;
    for index in 0..block_count {
        let entry = FIXED_HEADER + CHUNK_TABLE_PREFIX + index * BLOCK_ENTRY_SIZE;
        let raw_size = be_u32_at(data, entry)? as usize;
        let logical_size = be_u32_at(data, entry + 4)? as usize;
        let end = position
            .checked_add(raw_size)
            .ok_or_else(|| format_error(format!("BLTE block {index} size overflows")))?;
        if raw_size < 1 || end > data.len() {
            return Err(format_error(format!(
                "BLTE block {index} runs past the end of the stream"
            )));
        }
        let block = decode_block(&data[position..end], index)?;
        if block.len() != logical_size {
            return Err(format_error(format!(
                "BLTE block {index} decoded to {} bytes, expected {logical_size}",
                block.len()
            )));
        }
        out.extend_from_slice(&block);
        position = end;
    }
    Ok(out)
}

/// Decodes one block, which starts with its mode byte.
///
/// # Arguments
///
/// * `block` - The raw block bytes, including the mode byte.
/// * `index` - Zero-based block index, used in error messages.
///
/// # Returns
///
/// The decoded payload of the block.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] for an empty block, an unknown mode or invalid zlib data, and the encrypted and
/// unsupported variants for modes `E`, `4` and `F`.
fn decode_block(block: &[u8], index: usize) -> Result<Vec<u8>> {
    let Some((&mode, payload)) = block.split_first() else {
        return Err(format_error(format!("BLTE block {index} is empty")));
    };
    match mode {
        b'N' => Ok(payload.to_vec()),
        b'Z' => {
            let mut out = Vec::new();
            ZlibDecoder::new(payload)
                .read_to_end(&mut out)
                .map_err(|error| {
                    format_error(format!("BLTE block {index} has invalid zlib data: {error}"))
                })?;
            Ok(out)
        }
        b'E' => Err(WowReadError::EncryptedBlock { index }),
        b'4' | b'F' => Err(WowReadError::UnsupportedBlock {
            index,
            mode: char::from(mode),
        }),
        other => Err(format_error(format!(
            "BLTE block {index} has unknown mode byte 0x{other:02x}"
        ))),
    }
}
