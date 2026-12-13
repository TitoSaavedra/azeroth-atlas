//! Placement records of the `_obj0.adt` files: the `MODF` (WMO) and `MDDF` (M2) chunks and the string tables they index.
//!
//! Top-level chunks use the reversed-ID framing of the WDT and ADT files; [`ChunkIter`] returns the readable IDs. A
//! placement whose flag says the name is a `FileDataID` (`0x0008` for WMO, `0x0040` for M2) stores that ID directly.
//! Otherwise the record indexes a legacy string table: `MWID` then `MWMO` for WMO names, `MMID` then `MMDX` for M2 names.

use crate::chunk::{CHUNK_HEADER_LEN, Chunk};
use crate::error::{Result, format_error, le_u32_at};
use crate::m2::{MDDF_ENTRY_SIZE, MDDF_FLAG_USE_FILEDATAID, MddfEntry};
use crate::wmo::{MODF_ENTRY_SIZE, MODF_FLAG_USE_FILEDATAID, ModfEntry};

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

/// Parses the WMO placements of an `_obj0.adt` file (`MODF`, with the optional `MWID` and `MWMO` tables).
///
/// Every `MODF` payload is read in file order. The walk covers the whole file, so a framing error anywhere fails the
/// parse.
///
/// # Arguments
///
/// * `data` - Raw bytes of the `_obj0.adt` file.
///
/// # Returns
///
/// The placements in file order. Empty when the file has no `MODF` chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk framing is malformed, a `MODF` payload is not a multiple of
/// 64 bytes, or a legacy placement lacks a valid `MWID` or `MWMO` entry.
pub fn parse_obj0_modf(data: &[u8]) -> Result<Vec<ModfEntry>> {
    let mut mwmo: Option<&[u8]> = None;
    let mut mwid: Option<&[u8]> = None;
    let mut modf_payloads: Vec<&[u8]> = Vec::new();
    for chunk in ChunkIter::new(data) {
        let chunk = chunk?;
        match &chunk.id {
            b"MWMO" => mwmo = Some(chunk.payload),
            b"MWID" => mwid = Some(chunk.payload),
            b"MODF" => modf_payloads.push(chunk.payload),
            _ => {}
        }
    }
    if modf_payloads.is_empty() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();
    for modf in modf_payloads {
        if modf.len() % MODF_ENTRY_SIZE != 0 {
            return Err(format_error(format!(
                "MODF payload is {} bytes, expected a multiple of {MODF_ENTRY_SIZE}",
                modf.len()
            )));
        }
        for record in modf.chunks_exact(MODF_ENTRY_SIZE) {
            entries.push(parse_modf_record(record, mwid, mwmo)?);
        }
    }
    Ok(entries)
}

/// Decodes one 64-byte `MODF` record.
///
/// # Arguments
///
/// * `record` - The 64 bytes of the record.
/// * `mwid` - The `MWID` table, when the file has one.
/// * `mwmo` - The `MWMO` table, when the file has one.
///
/// # Returns
///
/// The placement. `scale` is `raw_scale / 1024` or `1.0` when `raw_scale` is `0`.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a legacy name lacks a valid `MWID` or `MWMO` entry.
fn parse_modf_record(record: &[u8], mwid: Option<&[u8]>, mwmo: Option<&[u8]>) -> Result<ModfEntry> {
    let name_id = le_u32_at(record, 0)?;
    let unique_id = le_u32_at(record, 4)?;
    let position = read_vec3(record, 8)?;
    let rotation_deg = read_vec3(record, 20)?;
    let bounds_min = read_vec3(record, 32)?;
    let bounds_max = read_vec3(record, 44)?;
    let flags = le_u16_at(record, 56)?;
    let doodad_set = le_u16_at(record, 58)?;
    let name_set = le_u16_at(record, 60)?;
    let raw_scale = le_u16_at(record, 62)?;

    let (file_data_id, name_path) = if flags & MODF_FLAG_USE_FILEDATAID != 0 {
        (Some(name_id), None)
    } else {
        let (Some(mwid), Some(mwmo)) = (mwid, mwmo) else {
            return Err(format_error(
                "MODF placement without modf_use_filedataid (0x0008) requires MWID and MWMO",
            ));
        };
        let mwid_off = name_id as usize * 4;
        if mwid_off + 4 > mwid.len() {
            return Err(format_error(format!(
                "MODF name_id {name_id} exceeds MWID entries ({})",
                mwid.len() / 4
            )));
        }
        let str_offset = le_u32_at(mwid, mwid_off)?;
        let name = read_c_string(mwmo, str_offset as usize, "MWMO")?.replace('\\', "/");
        (None, Some(name))
    };

    Ok(ModfEntry {
        file_data_id,
        name_path,
        unique_id,
        position,
        rotation_deg,
        bounds_min,
        bounds_max,
        scale: if raw_scale != 0 {
            f64::from(raw_scale) / 1024.0
        } else {
            1.0
        },
        flags,
        doodad_set,
        name_set,
    })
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

/// Parses the M2 placements of an `_obj0.adt` file (`MDDF`, with the optional `MMID` and `MMDX` tables).
///
/// # Arguments
///
/// * `data` - Raw bytes of the `_obj0.adt` file.
///
/// # Returns
///
/// The placements in file order. Empty when the file has no `MDDF` chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk framing is malformed, a `MDDF` payload is not a multiple of 36
/// bytes, or a legacy placement lacks a valid `MMID` or `MMDX` entry.
pub fn parse_obj0_mddf(data: &[u8]) -> Result<Vec<MddfEntry>> {
    let mut mmdx: Option<&[u8]> = None;
    let mut mmid: Option<&[u8]> = None;
    let mut mddf_payloads: Vec<&[u8]> = Vec::new();
    for chunk in ChunkIter::new(data) {
        let chunk = chunk?;
        match &chunk.id {
            b"MMDX" => mmdx = Some(chunk.payload),
            b"MMID" => mmid = Some(chunk.payload),
            b"MDDF" => mddf_payloads.push(chunk.payload),
            _ => {}
        }
    }
    if mddf_payloads.is_empty() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();
    for mddf in mddf_payloads {
        if mddf.len() % MDDF_ENTRY_SIZE != 0 {
            return Err(format_error(format!(
                "MDDF payload is {} bytes, expected a multiple of {MDDF_ENTRY_SIZE}",
                mddf.len()
            )));
        }
        for record in mddf.chunks_exact(MDDF_ENTRY_SIZE) {
            entries.push(parse_mddf_record(record, mmid, mmdx)?);
        }
    }
    Ok(entries)
}

/// Decodes one 36-byte `MDDF` record.
///
/// # Arguments
///
/// * `record` - The 36 bytes of the record.
/// * `mmid` - The `MMID` table, when the file has one.
/// * `mmdx` - The `MMDX` table, when the file has one.
///
/// # Returns
///
/// The placement. `scale` is `raw_scale / 1024` or `1.0` when `raw_scale` is `0`.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a legacy name lacks a valid `MMID` or `MMDX` entry.
fn parse_mddf_record(record: &[u8], mmid: Option<&[u8]>, mmdx: Option<&[u8]>) -> Result<MddfEntry> {
    let name_id = le_u32_at(record, 0)?;
    let unique_id = le_u32_at(record, 4)?;
    let position = read_vec3(record, 8)?;
    let rotation_deg = read_vec3(record, 20)?;
    let raw_scale = le_u16_at(record, 32)?;
    let flags = le_u16_at(record, 34)?;

    let (file_data_id, name_path) = if flags & MDDF_FLAG_USE_FILEDATAID != 0 {
        (Some(name_id), None)
    } else {
        let (Some(mmid), Some(mmdx)) = (mmid, mmdx) else {
            return Err(format_error(
                "MDDF placement without mddf_use_filedataid (0x0040) requires MMID and MMDX",
            ));
        };
        let mmid_off = name_id as usize * 4;
        if mmid_off + 4 > mmid.len() {
            return Err(format_error(format!(
                "MDDF name_id {name_id} exceeds MMID entries ({})",
                mmid.len() / 4
            )));
        }
        let str_offset = le_u32_at(mmid, mmid_off)?;
        let name = read_c_string(mmdx, str_offset as usize, "MMDX")?.replace('\\', "/");
        (None, Some(name))
    };

    Ok(MddfEntry {
        file_data_id,
        name_path,
        unique_id,
        position,
        rotation_deg,
        scale: if raw_scale != 0 {
            f64::from(raw_scale) / 1024.0
        } else {
            1.0
        },
        flags,
    })
}
