//! Crate-private byte helpers shared by the chunked-format readers: the chunk walker and bounds-checked little-endian
//! reads.

use crate::chunk::{CHUNK_HEADER_LEN, Chunk};
use crate::error::{Result, format_error};

/// Lazy walk over the top-level chunks of a file, with readable IDs.
///
/// Yields the chunks in file order. A truncated header or a payload that runs past the end of the file is yielded as one
/// error, after which the walk stops. Consumers that stop early never see the framing errors that follow.
pub(crate) struct ChunkIter<'a> {
    data: &'a [u8],
    position: usize,
}

impl<'a> ChunkIter<'a> {
    /// Starts a walk over the chunks of `data`.
    ///
    /// # Arguments
    ///
    /// * `data` - The complete file bytes.
    ///
    /// # Returns
    ///
    /// An iterator positioned at the first chunk.
    pub(crate) fn new(data: &'a [u8]) -> Self {
        Self { data, position: 0 }
    }
}

impl<'a> Iterator for ChunkIter<'a> {
    type Item = Result<Chunk<'a>>;

    /// Returns the next chunk, or the framing error that ends the walk.
    ///
    /// # Returns
    ///
    /// `None` at the end of the file, otherwise the next chunk or the error.
    ///
    /// # Errors
    ///
    /// Yields `Err` when a chunk header is truncated or a chunk runs past the end of the file; the walk ends after it.
    fn next(&mut self) -> Option<Self::Item> {
        let start = self.position;
        if start >= self.data.len() {
            return None;
        }
        let header_end = start + CHUNK_HEADER_LEN;
        if header_end > self.data.len() {
            self.position = self.data.len();
            return Some(Err(format_error("chunk header is truncated")));
        }
        let size = u32::from_le_bytes([
            self.data[start + 4],
            self.data[start + 5],
            self.data[start + 6],
            self.data[start + 7],
        ]) as usize;
        let end = match header_end.checked_add(size) {
            Some(end) if end <= self.data.len() => end,
            _ => {
                self.position = self.data.len();
                return Some(Err(format_error("chunk runs past the end of the file")));
            }
        };
        self.position = end;
        let id = [
            self.data[start + 3],
            self.data[start + 2],
            self.data[start + 1],
            self.data[start],
        ];
        Some(Ok(Chunk {
            id,
            payload: &self.data[header_end..end],
        }))
    }
}

/// Returns `len` bytes starting at `at`, failing with a format error when the slice is too short.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first byte.
/// * `len` - Number of bytes wanted.
///
/// # Returns
///
/// The sub-slice.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than `len` bytes are available at `at`.
pub(crate) fn bytes_at(data: &[u8], at: usize, len: usize) -> Result<&[u8]> {
    at.checked_add(len)
        .and_then(|end| data.get(at..end))
        .ok_or_else(|| {
            format_error(format!(
                "need {len} bytes at offset {at}, have {}",
                data.len()
            ))
        })
}

/// Reads a little-endian `u16` at `at`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the integer.
///
/// # Returns
///
/// The decoded value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than two bytes are available at `at`.
pub(crate) fn le_u16_at(data: &[u8], at: usize) -> Result<u16> {
    let bytes = bytes_at(data, at, 2)?;
    Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
}

/// Reads a little-endian `i32` at `at`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the integer.
///
/// # Returns
///
/// The decoded value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than four bytes are available at `at`.
pub(crate) fn le_i32_at(data: &[u8], at: usize) -> Result<i32> {
    let bytes = bytes_at(data, at, 4)?;
    Ok(i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Reads a little-endian `f32` at `at`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the float.
///
/// # Returns
///
/// The decoded value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than four bytes are available at `at`.
pub(crate) fn le_f32_at(data: &[u8], at: usize) -> Result<f32> {
    let bytes = bytes_at(data, at, 4)?;
    Ok(f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Reads the NUL-terminated UTF-8 string at `offset` of a string table.
///
/// Invalid UTF-8 is decoded lossily, as the Python importer does with `errors="replace"`. The caller normalizes the
/// separators.
///
/// # Arguments
///
/// * `table` - Raw string-table bytes (`MWMO`, `MOTX` or `MMDX`).
/// * `offset` - Byte offset into `table`.
/// * `table_name` - Chunk name used in error messages.
///
/// # Returns
///
/// The string up to the first NUL byte.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when `offset` is at or past the end of `table`.
pub(crate) fn read_c_string(table: &[u8], offset: usize, table_name: &str) -> Result<String> {
    if offset >= table.len() {
        return Err(format_error(format!(
            "{table_name} string offset {offset} out of bounds (size {})",
            table.len()
        )));
    }
    let raw = &table[offset..];
    let end = raw.iter().position(|byte| *byte == 0).unwrap_or(raw.len());
    Ok(String::from_utf8_lossy(&raw[..end]).into_owned())
}

/// Reads three consecutive little-endian `f32` values and widens them to `f64`, as the Python importer does.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first float.
///
/// # Returns
///
/// The three values.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than twelve bytes are available at `at`.
pub(crate) fn read_vec3(data: &[u8], at: usize) -> Result<[f64; 3]> {
    Ok([
        f64::from(le_f32_at(data, at)?),
        f64::from(le_f32_at(data, at + 4)?),
        f64::from(le_f32_at(data, at + 8)?),
    ])
}

/// Reads one byte at `at`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the value.
///
/// # Returns
///
/// The byte.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when `at` is at or past the end of `data`.
// Called by the `collision-adt-terrain` and `collision-wmo` parsers.
#[allow(dead_code)]
pub(crate) fn le_u8_at(data: &[u8], at: usize) -> Result<u8> {
    let bytes = bytes_at(data, at, 1)?;
    Ok(bytes[0])
}

/// Reads a little-endian `u64` at `at`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the integer.
///
/// # Returns
///
/// The decoded value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than eight bytes are available at `at`.
// Called by the `collision-mh2o` parser for the attribute masks.
#[allow(dead_code)]
pub(crate) fn le_u64_at(data: &[u8], at: usize) -> Result<u64> {
    let bytes = bytes_at(data, at, 8)?;
    Ok(u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]))
}

#[cfg(test)]
mod tests {
    use super::{
        ChunkIter, bytes_at, le_f32_at, le_i32_at, le_u8_at, le_u16_at, le_u64_at, read_c_string,
        read_vec3,
    };
    use crate::WowReadError;

    #[test]
    fn reads_decode_little_endian_values() {
        let data = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08];
        assert_eq!(le_u8_at(&data, 7).unwrap(), 0x08);
        assert_eq!(le_u16_at(&data, 1).unwrap(), 0x0302);
        assert_eq!(le_i32_at(&data, 4).unwrap(), 0x0807_0605);
        assert_eq!(le_u64_at(&data, 0).unwrap(), 0x0807_0605_0403_0201);
        assert_eq!(bytes_at(&data, 6, 2).unwrap(), &[0x07, 0x08]);
        let float = 1.5f32.to_le_bytes();
        assert!((le_f32_at(&float, 0).unwrap() - 1.5).abs() < f32::EPSILON);
    }

    #[test]
    fn reads_past_the_end_are_format_errors() {
        let data = [0u8; 8];
        assert!(matches!(le_u8_at(&data, 8), Err(WowReadError::Format(_))));
        assert!(matches!(le_u16_at(&data, 7), Err(WowReadError::Format(_))));
        assert!(matches!(le_i32_at(&data, 5), Err(WowReadError::Format(_))));
        assert!(matches!(le_f32_at(&data, 5), Err(WowReadError::Format(_))));
        assert!(matches!(le_u64_at(&data, 1), Err(WowReadError::Format(_))));
        assert!(matches!(
            bytes_at(&data, usize::MAX, 2),
            Err(WowReadError::Format(_))
        ));
        assert!(matches!(read_vec3(&data, 0), Err(WowReadError::Format(_))));
        assert!(matches!(le_u64_at(&[], 0), Err(WowReadError::Format(_))));
    }

    #[test]
    fn read_c_string_stops_at_nul_and_rejects_bad_offsets() {
        assert_eq!(read_c_string(b"ab\0cd", 3, "T").unwrap(), "cd");
        assert_eq!(read_c_string(b"ab\0cd", 0, "T").unwrap(), "ab");
        assert!(matches!(
            read_c_string(b"ab", 2, "T"),
            Err(WowReadError::Format(_))
        ));
    }

    #[test]
    fn chunk_walk_yields_chunks_then_one_framing_error() {
        let mut data = Vec::new();
        data.extend_from_slice(b"DIAM");
        data.extend_from_slice(&2u32.to_le_bytes());
        data.extend_from_slice(&[9, 9]);
        let ids: Vec<_> = ChunkIter::new(&data)
            .map(|chunk| chunk.unwrap().id)
            .collect();
        assert_eq!(ids, vec![*b"MAID"]);

        data.extend_from_slice(b"DIAM\x05\x00\x00\x00ab");
        let results: Vec<_> = ChunkIter::new(&data).collect();
        assert_eq!(results.len(), 2);
        assert!(results[1].is_err());

        let truncated: Vec<_> = ChunkIter::new(b"DIA").collect();
        assert_eq!(truncated.len(), 1);
        assert!(truncated[0].is_err());
        assert_eq!(ChunkIter::new(&[]).count(), 0);
    }
}
