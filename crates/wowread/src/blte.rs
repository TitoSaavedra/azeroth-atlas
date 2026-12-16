//! BLTE container decoding.
//!
//! Layout (big-endian integers):
//! - `BLTE` magic, then a `u32` header size. A header size of 0 means one block that runs to the end of the stream.
//! - Otherwise the chunk table follows: a `u8` table format (`0x0F`), a `u24` block count, and per block a `u32` raw
//!   size (includes the mode byte), a `u32` logical size and a 16-byte checksum. The header size equals
//!   `8 + 4 + 24 * block_count`, and the blocks start right after the header.
//! - Each block starts with a mode byte: `N` plain, `Z` zlib, `E` encrypted, `F` recursive, `4` LZ4.
//!
//! Only `N` and `Z` are decoded. [`decode_blte`] yields [`WowReadError::EncryptedBlock`] for mode `E`, whereas
//! [`decode_blte_zero_encrypted`] replaces an `E` block of a chunk table by zero bytes of its logical size (up to a
//! per-block cap; streams without a chunk table still yield [`WowReadError::EncryptedBlock`]). Modes `4` and `F`
//! always yield [`WowReadError::UnsupportedBlock`].

use std::io::Read;

use flate2::read::ZlibDecoder;

use crate::error::{Result, WowReadError, be_u32_at, format_error};

/// Magic bytes that open every BLTE stream.
pub const BLTE_MAGIC: &[u8; 4] = b"BLTE";

const TABLE_FORMAT: u8 = 0x0F;
const BLOCK_ENTRY_SIZE: usize = 24;
const FIXED_HEADER: usize = 8;
const CHUNK_TABLE_PREFIX: usize = 4;

/// Maximum logical size in bytes that [`decode_blte_zero_encrypted`] will zero-fill for a single encrypted block.
const MAX_ZERO_FILL_BYTES: usize = 64 * 1024 * 1024;

/// Policy for handling encrypted (`E`) blocks in a chunk-table BLTE stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EncryptedPolicy {
    /// Fail with [`WowReadError::EncryptedBlock`].
    Error,
    /// Replace an `E` block of a chunk table with zero bytes of its logical size.
    ZeroFill,
}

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
    decode_blte_with(data, EncryptedPolicy::Error)
}

/// Decodes a whole BLTE stream into one buffer, replacing encrypted blocks of a chunk table with zero bytes.
///
/// # Arguments
///
/// * `data` - The complete BLTE stream, starting with the `BLTE` magic.
///
/// # Returns
///
/// The concatenated decoded payload of every block, in order, with each `E` block of a chunk table replaced by
/// `logical_size` zero bytes.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] for a bad magic, an inconsistent chunk table, a truncated block, an `E` block whose
/// logical size exceeds 64 MiB, a block whose decoded size differs from its logical size, or invalid zlib data. Returns
/// [`WowReadError::EncryptedBlock`] for a stream without a chunk table whose block has mode `E`, and
/// [`WowReadError::UnsupportedBlock`] for modes `4` and `F`.
pub fn decode_blte_zero_encrypted(data: &[u8]) -> Result<Vec<u8>> {
    decode_blte_with(data, EncryptedPolicy::ZeroFill)
}

/// Decodes a whole BLTE stream using the given policy for encrypted blocks.
///
/// # Arguments
///
/// * `data` - The complete BLTE stream, starting with the `BLTE` magic.
/// * `policy` - How to handle mode `E` blocks inside a chunk table.
///
/// # Returns
///
/// The concatenated decoded payload of every block, in order.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] for framing, bounds, size-cap, length-mismatch or zlib errors,
/// [`WowReadError::EncryptedBlock`] when mode `E` is disallowed or has no chunk table, and
/// [`WowReadError::UnsupportedBlock`] for modes `4` and `F`.
fn decode_blte_with(data: &[u8], policy: EncryptedPolicy) -> Result<Vec<u8>> {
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
        if policy == EncryptedPolicy::ZeroFill && data[position] == b'E' {
            if logical_size > MAX_ZERO_FILL_BYTES {
                return Err(format_error(format!(
                    "BLTE block {index} zero-fill size {logical_size} exceeds limit {MAX_ZERO_FILL_BYTES}"
                )));
            }
            let new_len = out
                .len()
                .checked_add(logical_size)
                .ok_or_else(|| format_error(format!("BLTE block {index} output size overflows")))?;
            out.resize(new_len, 0);
            position = end;
            continue;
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

#[cfg(test)]
mod tests {
    use std::io::Write;

    use flate2::Compression;
    use flate2::write::ZlibEncoder;

    use super::*;
    use crate::test_fixtures::assert_never_panics;

    /// Builds a chunk-table BLTE stream from `(raw_block, logical_size)` pairs.
    fn chunk_table_stream(blocks: &[(&[u8], u32)]) -> Vec<u8> {
        let count = u32::try_from(blocks.len()).unwrap();
        let header_size =
            u32::try_from(FIXED_HEADER + CHUNK_TABLE_PREFIX + BLOCK_ENTRY_SIZE * blocks.len())
                .unwrap();
        let mut out = BLTE_MAGIC.to_vec();
        out.extend_from_slice(&header_size.to_be_bytes());
        out.push(TABLE_FORMAT);
        out.extend_from_slice(&count.to_be_bytes()[1..4]);
        for (raw, logical_size) in blocks {
            let raw_size = u32::try_from(raw.len()).unwrap();
            out.extend_from_slice(&raw_size.to_be_bytes());
            out.extend_from_slice(&logical_size.to_be_bytes());
            out.extend_from_slice(&[0u8; 16]);
        }
        for (raw, _) in blocks {
            out.extend_from_slice(raw);
        }
        out
    }

    /// Compresses bytes into a mode-`Z` BLTE block.
    fn zlib_block(payload: &[u8]) -> Vec<u8> {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(payload).unwrap();
        let mut block = vec![b'Z'];
        block.extend_from_slice(&encoder.finish().unwrap());
        block
    }

    /// Builds a three-block chunk-table stream: `N` (5 bytes), `E` (logical 7), `Z` (4 bytes).
    fn mixed_n_e_z_stream() -> Vec<u8> {
        let plain = b"Nhello";
        let encrypted = b"Ecipher";
        let compressed = zlib_block(b"test");
        chunk_table_stream(&[(plain, 5), (encrypted, 7), (&compressed, 4)])
    }

    #[test]
    fn chunk_table_with_plain_encrypted_and_zlib_blocks() {
        let stream = mixed_n_e_z_stream();

        let decoded = decode_blte_zero_encrypted(&stream).unwrap();
        let mut expected = Vec::new();
        expected.extend_from_slice(b"hello");
        expected.extend_from_slice(&[0u8; 7]);
        expected.extend_from_slice(b"test");
        assert_eq!(decoded.len(), 16);
        assert_eq!(decoded, expected);

        let err = decode_blte(&stream).unwrap_err();
        assert!(matches!(err, WowReadError::EncryptedBlock { index: 1 }));
    }

    #[test]
    fn single_block_stream_with_encrypted_mode_fails_in_both_decoders() {
        let mut stream = BLTE_MAGIC.to_vec();
        stream.extend_from_slice(&0u32.to_be_bytes());
        stream.push(b'E');
        stream.extend_from_slice(b"cipher");

        assert!(matches!(
            decode_blte(&stream),
            Err(WowReadError::EncryptedBlock { index: 0 })
        ));
        assert!(matches!(
            decode_blte_zero_encrypted(&stream),
            Err(WowReadError::EncryptedBlock { index: 0 })
        ));
    }

    #[test]
    fn encrypted_block_past_end_of_stream_returns_format_error() {
        let header_size =
            u32::try_from(FIXED_HEADER + CHUNK_TABLE_PREFIX + BLOCK_ENTRY_SIZE).unwrap();
        let mut stream = BLTE_MAGIC.to_vec();
        stream.extend_from_slice(&header_size.to_be_bytes());
        stream.push(TABLE_FORMAT);
        stream.extend_from_slice(&1u32.to_be_bytes()[1..4]);
        // Claim raw_size = 20, logical_size = 4, but append only 3 bytes.
        stream.extend_from_slice(&20u32.to_be_bytes());
        stream.extend_from_slice(&4u32.to_be_bytes());
        stream.extend_from_slice(&[0u8; 16]);
        stream.extend_from_slice(&[b'E', 1, 2]);

        assert!(matches!(
            decode_blte_zero_encrypted(&stream),
            Err(WowReadError::Format(_))
        ));
    }

    #[test]
    fn encrypted_block_above_zero_fill_limit_returns_format_error_without_allocating() {
        let oversized = u32::try_from(MAX_ZERO_FILL_BYTES + 1).unwrap();
        let stream = chunk_table_stream(&[(&[b'E', 0xAA], oversized)]);
        assert!(stream.len() < 64);

        let err = decode_blte_zero_encrypted(&stream).unwrap_err();
        match err {
            WowReadError::Format(message) => {
                assert!(message.contains('0'), "expected block index in {message}");
                assert!(
                    message.contains(&oversized.to_string()),
                    "expected size in {message}"
                );
            }
            other => panic!("expected Format error, got {other:?}"),
        }
    }

    #[test]
    fn recursive_and_lz4_blocks_return_unsupported_block() {
        let f_stream = chunk_table_stream(&[(&[b'F', 1, 2, 3], 3)]);
        assert!(matches!(
            decode_blte_zero_encrypted(&f_stream),
            Err(WowReadError::UnsupportedBlock {
                index: 0,
                mode: 'F'
            })
        ));

        let lz4_stream = chunk_table_stream(&[(&[b'4', 1, 2, 3], 3)]);
        assert!(matches!(
            decode_blte_zero_encrypted(&lz4_stream),
            Err(WowReadError::UnsupportedBlock {
                index: 0,
                mode: '4'
            })
        ));
    }

    #[test]
    fn decode_blte_zero_encrypted_never_panics_on_damaged_streams() {
        let stream = mixed_n_e_z_stream();
        assert_never_panics(
            "decode_blte_zero_encrypted",
            0xB17E,
            256,
            &stream,
            decode_blte_zero_encrypted,
        );
    }
}
