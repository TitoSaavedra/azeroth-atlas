//! `WMB2` batch reading and 4x4 chunk packing (port of `importer/src/wowmap_import/buildings_chunks.py`).
//!
//! The Python module merges per-ADT `WMB2` v2 tiles into one chunk file per 4x4 ADT group, grouping the vertex payloads
//! by texture `FileDataID`. This module holds the pure binary part: read the batches of a v2 tile and merge a set of
//! batches into one v2 payload. The directory walk and the `index.json` update stay in the CLI.

use crate::buildings::{WMB_HEADER_LEN, WMB_MAGIC, WMB_VERSION, WMB_VERTEX_STRIDE};
use crate::error::EncodeError;

/// Byte length of one v2 batch record: texture `FileDataID`, first vertex and vertex count.
const BATCH_BYTES: usize = 12;

/// One batch of a `WMB2` v2 tile: its texture and its raw vertex payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WmbBatch<'a> {
    /// Texture `FileDataID` of the batch.
    pub texture_fdid: u32,
    /// Raw 28-byte vertex records.
    pub payload: &'a [u8],
}

/// Reads the batches of one `WMB2` v2 tile.
///
/// # Arguments
///
/// * `data` - The complete tile bytes.
///
/// # Returns
///
/// The batches with a non-zero vertex count, in table order. A file that is not a non-empty v2 tile returns an empty
/// list, as the Python helper does.
#[must_use]
pub fn read_wmb_batches(data: &[u8]) -> Vec<WmbBatch<'_>> {
    if data.len() < WMB_HEADER_LEN {
        return Vec::new();
    }
    let version = u32::from_le_bytes(match data.get(4..8).and_then(|s| s.first_chunk::<4>()) {
        Some(bytes) => *bytes,
        None => return Vec::new(),
    });
    let vertex_count =
        u32::from_le_bytes(match data.get(8..12).and_then(|s| s.first_chunk::<4>()) {
            Some(bytes) => *bytes,
            None => return Vec::new(),
        });
    let batch_count =
        u32::from_le_bytes(match data.get(12..16).and_then(|s| s.first_chunk::<4>()) {
            Some(bytes) => *bytes,
            None => return Vec::new(),
        });
    if data.get(..4) != Some(&WMB_MAGIC)
        || version != WMB_VERSION
        || vertex_count == 0
        || batch_count == 0
    {
        return Vec::new();
    }
    let payload_offset = WMB_HEADER_LEN + batch_count as usize * BATCH_BYTES;
    let expected = payload_offset + vertex_count as usize * WMB_VERTEX_STRIDE;
    if data.len() < expected {
        return Vec::new();
    }
    let mut out = Vec::new();
    for index in 0..batch_count as usize {
        let base = WMB_HEADER_LEN + index * BATCH_BYTES;
        let Some(table) = data
            .get(base..base + BATCH_BYTES)
            .and_then(|s| s.first_chunk::<12>())
        else {
            return Vec::new();
        };
        let texture_fdid = u32::from_le_bytes([table[0], table[1], table[2], table[3]]);
        let first = u32::from_le_bytes([table[4], table[5], table[6], table[7]]) as usize;
        let count = u32::from_le_bytes([table[8], table[9], table[10], table[11]]) as usize;
        if count == 0 {
            continue;
        }
        let start = payload_offset + first * WMB_VERTEX_STRIDE;
        let end = start + count * WMB_VERTEX_STRIDE;
        if let Some(payload) = data.get(start..end) {
            out.push(WmbBatch {
                texture_fdid,
                payload,
            });
        }
    }
    out
}

/// Merges batches into one `WMB2` v2 payload, grouping the vertex runs by texture.
///
/// Batches are sorted by `FileDataID`; the vertex runs of one texture are concatenated. The result is the format the
/// Python `pack_wmb_4x4_chunks` writes for each 4x4 group.
///
/// # Arguments
///
/// * `batches` - The batches to merge, in any order.
///
/// # Returns
///
/// The complete v2 tile bytes.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when a batch is empty, its payload is not a multiple of the vertex stride, or
/// a count overflows `u32`.
pub fn merge_wmb_batches(batches: &[(u32, Vec<u8>)]) -> Result<Vec<u8>, EncodeError> {
    let mut by_fdid: std::collections::BTreeMap<u32, Vec<u8>> = std::collections::BTreeMap::new();
    for (fdid, payload) in batches {
        if payload.is_empty() || !payload.len().is_multiple_of(WMB_VERTEX_STRIDE) {
            return Err(EncodeError::InvalidInput(format!(
                "batch {fdid} holds {} bytes, not a multiple of {WMB_VERTEX_STRIDE}",
                payload.len()
            )));
        }
        by_fdid.entry(*fdid).or_default().extend_from_slice(payload);
    }
    let mut cursor = 0_u32;
    let mut table = Vec::with_capacity(by_fdid.len() * BATCH_BYTES);
    let mut body = Vec::new();
    for (fdid, payload) in &by_fdid {
        let count = u32::try_from(payload.len() / WMB_VERTEX_STRIDE)
            .map_err(|_| EncodeError::InvalidInput("vertex count does not fit u32".to_owned()))?;
        table.extend_from_slice(&fdid.to_le_bytes());
        table.extend_from_slice(&cursor.to_le_bytes());
        table.extend_from_slice(&count.to_le_bytes());
        cursor = cursor
            .checked_add(count)
            .ok_or_else(|| EncodeError::InvalidInput("vertex count overflows".to_owned()))?;
        body.extend_from_slice(payload);
    }
    let mut out = Vec::with_capacity(WMB_HEADER_LEN + table.len() + body.len());
    out.extend_from_slice(&WMB_MAGIC);
    out.extend_from_slice(&WMB_VERSION.to_le_bytes());
    out.extend_from_slice(&cursor.to_le_bytes());
    out.extend_from_slice(
        &u32::try_from(by_fdid.len())
            .unwrap_or(u32::MAX)
            .to_le_bytes(),
    );
    out.extend_from_slice(&table);
    out.extend_from_slice(&body);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A two-batch v2 tile round-trips through the reader and the merger.
    #[test]
    fn batches_round_trip() {
        let payload_a = vec![1_u8; WMB_VERTEX_STRIDE];
        let payload_b = vec![2_u8; WMB_VERTEX_STRIDE * 2];
        let tile =
            merge_wmb_batches(&[(7, payload_b.clone()), (5, payload_a.clone())]).expect("merge");
        let batches = read_wmb_batches(&tile);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].texture_fdid, 5);
        assert_eq!(batches[0].payload, payload_a.as_slice());
        assert_eq!(batches[1].texture_fdid, 7);
        assert_eq!(batches[1].payload, payload_b.as_slice());
    }

    /// A non-WMB2 payload reads as empty.
    #[test]
    fn a_foreign_file_has_no_batches() {
        assert!(read_wmb_batches(b"not a tile").is_empty());
    }
}
