//! WDC5 DB2 parser for `dbfilesclient/uimapassignment.db2` (port of `importer/src/wowread/db2.py`).
//!
//! The file maps a `UiMapID` to the WoW world bounds of its zone map, which the NPC service points use to convert
//! QuestieDB zone percentages into world yards. Only the unencrypted sections are read. Pure: the caller reads the
//! bytes and passes them in.

use std::collections::{BTreeMap, BTreeSet};

use crate::error::{Result, format_error};

/// `UiMapID` of the multi-continent Azeroth world map, which the service points skip.
pub const WORLD_UIMAP_ID: i64 = 947;

/// Magic of the WDC5 DB2 files.
const WDC5_MAGIC: &[u8; 4] = b"WDC5";

/// Offset of the 128-byte schema block.
const SCHEMA_OFFSET: usize = 8;

/// Size of the schema block.
const SCHEMA_SIZE: usize = 128;

/// Offset of the header fields decoded below.
const MAIN_HEADER_OFFSET: usize = SCHEMA_OFFSET + SCHEMA_SIZE;

/// Number of header integers after the schema: nine `u32`, two `u16` and seven more `u32`.
const MAIN_HEADER_BYTES: usize = 9 * 4 + 2 * 2 + 7 * 4;

/// Byte offset of `field_count` inside the main header (index 1).
const HEADER_FIELD_COUNT: usize = 4;

/// Header offset of the layout hash (index 5: nine `u32` before the two `u16` fields).
const HEADER_LAYOUT_HASH: usize = 5 * 4;

/// Layout hash of the `UiMapAssignment.db2` schema this parser reads (`0xC9CC8DFB`).
pub const UIMAP_ASSIGNMENT_LAYOUT_HASH: u32 = 0xC9CC_8DFB;

/// Byte offset of `record_size` inside the main header (index 2).
const HEADER_RECORD_SIZE: usize = 8;

/// Byte offset of the field storage info size (index 14: 9 `u32`, 2 `u16`, then 3 `u32`).
const HEADER_FSI_SIZE: usize = 9 * 4 + 2 * 2 + 3 * 4;

/// Byte offset of the pallet data size (index 16).
const HEADER_PALLET_SIZE: usize = HEADER_FSI_SIZE + 2 * 4;

/// Byte offset of the section count (index 17).
const HEADER_SECTION_COUNT: usize = HEADER_FSI_SIZE + 3 * 4;

/// Byte size of one section header (`<Q8I`: key hash, file offset, record count and five unused words).
const SECTION_HEADER_BYTES: usize = 40;

/// Byte size of one field info entry.
const FIELD_INFO_BYTES: usize = 4;

/// Byte size of one field storage descriptor.
const FIELD_STORAGE_INFO_BYTES: usize = 24;

/// Storage type: bitpacked field.
const STORAGE_BITPACKED: u32 = 1;

/// Storage type: constant value in the descriptor.
const STORAGE_COMMON: u32 = 2;

/// Storage type: 32-bit pallet.
const STORAGE_PALLET: u32 = 3;

/// Storage type: pallet array.
const STORAGE_PALLET_ARRAY: u32 = 4;

/// Storage type: signed bitpacked field.
const STORAGE_BITPACKED_SIGNED: u32 = 5;

/// One `UiMapAssignment.db2` row.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UiMapAssignment {
    /// Unique record id.
    pub assignment_id: i64,
    /// UI map identifier (`UiMapID`).
    pub ui_map_id: i64,
    /// Continent or instance map id (`0`, `1`, `2991`, ...).
    pub map_id: i64,
    /// `AreaTable` id, `0` for continent maps.
    pub area_id: i64,
    /// Normalised UI rectangle minimum `(x, y)`.
    pub ui_min: (f32, f32),
    /// Normalised UI rectangle maximum `(x, y)`.
    pub ui_max: (f32, f32),
    /// Minimum WoW `x` (south edge, yards).
    pub min_x: f32,
    /// Minimum WoW `y` (east edge, yards).
    pub min_y: f32,
    /// Minimum WoW `z` (yards).
    pub min_z: f32,
    /// Maximum WoW `x` (north edge, yards).
    pub max_x: f32,
    /// Maximum WoW `y` (west edge, yards).
    pub max_y: f32,
    /// Maximum WoW `z` (yards).
    pub max_z: f32,
}

impl UiMapAssignment {
    /// Converts QuestieDB zone percentages to WoW world yards.
    ///
    /// `x_pct` grows west to east (`max_y` to `min_y`) and `y_pct` grows north to south (`max_x` to `min_x`).
    ///
    /// # Arguments
    ///
    /// * `x_pct` - Horizontal percentage in `0..=100`.
    /// * `y_pct` - Vertical percentage in `0..=100`.
    ///
    /// # Returns
    ///
    /// `(wow_x, wow_y)` in yards.
    #[must_use]
    pub fn pct_to_wow_coords(&self, x_pct: f64, y_pct: f64) -> (f64, f64) {
        let wow_x = f64::from(self.max_x)
            - (y_pct / 100.0) * (f64::from(self.max_x) - f64::from(self.min_x));
        let wow_y = f64::from(self.max_y)
            - (x_pct / 100.0) * (f64::from(self.max_y) - f64::from(self.min_y));
        (wow_x, wow_y)
    }
}

/// One WDC5 section header.
#[derive(Debug, Clone, Copy)]
struct Section {
    /// Encryption key hash; `0` for unencrypted sections.
    tact_key_hash: u64,
    /// Byte offset of the first record.
    file_offset: u32,
    /// Records in the section.
    record_count: u32,
}

/// One WDC5 field storage descriptor.
#[derive(Debug, Clone, Copy)]
struct FieldStorage {
    /// Bit offset of the field inside the record.
    field_offset_bits: u16,
    /// Bit width of the field.
    field_size_bits: u16,
    /// Bytes of additional pallet data.
    additional_data_size: u32,
    /// Storage type.
    storage_type: u32,
    /// Constant value of a common field.
    val1: u32,
}

/// Reads a little-endian `u16` at a byte offset.
///
/// # Arguments
///
/// * `data` - The file bytes.
/// * `offset` - Byte offset.
///
/// # Returns
///
/// The value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the file ends early.
fn read_u16(data: &[u8], offset: usize) -> Result<u16> {
    data.get(offset..offset + 2)
        .and_then(|slice| slice.first_chunk::<2>())
        .map(|bytes| u16::from_le_bytes(*bytes))
        .ok_or_else(|| format_error(format!("UiMapAssignment.db2 ends at byte {offset}")))
}

/// Reads a little-endian `u32` at a byte offset.
///
/// # Arguments
///
/// * `data` - The file bytes.
/// * `offset` - Byte offset.
///
/// # Returns
///
/// The value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the file ends early.
fn read_u32(data: &[u8], offset: usize) -> Result<u32> {
    data.get(offset..offset + 4)
        .and_then(|slice| slice.first_chunk::<4>())
        .map(|bytes| u32::from_le_bytes(*bytes))
        .ok_or_else(|| format_error(format!("UiMapAssignment.db2 ends at byte {offset}")))
}

/// Reads a little-endian `u64` at a byte offset.
///
/// # Arguments
///
/// * `data` - The file bytes.
/// * `offset` - Byte offset.
///
/// # Returns
///
/// The value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the file ends early.
fn read_u64(data: &[u8], offset: usize) -> Result<u64> {
    data.get(offset..offset + 8)
        .and_then(|slice| slice.first_chunk::<8>())
        .map(|bytes| u64::from_le_bytes(*bytes))
        .ok_or_else(|| format_error(format!("UiMapAssignment.db2 ends at byte {offset}")))
}

/// Reads a little-endian `f32` at a byte offset.
///
/// # Arguments
///
/// * `data` - The file bytes.
/// * `offset` - Byte offset.
///
/// # Returns
///
/// The value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the file ends early.
fn read_f32(data: &[u8], offset: usize) -> Result<f32> {
    data.get(offset..offset + 4)
        .and_then(|slice| slice.first_chunk::<4>())
        .map(|bytes| f32::from_le_bytes(*bytes))
        .ok_or_else(|| format_error(format!("UiMapAssignment.db2 ends at byte {offset}")))
}

/// Reads a little-endian bit field from one record.
///
/// # Arguments
///
/// * `record` - Raw bytes of one record.
/// * `bit_offset` - Starting bit.
/// * `bit_size` - Bit width.
/// * `signed` - Whether to sign-extend the value.
///
/// # Returns
///
/// The value, `0` for an empty field.
fn read_bits(record: &[u8], bit_offset: u16, bit_size: u16, signed: bool) -> i64 {
    if bit_size == 0 {
        return 0;
    }
    let mut raw: u64 = 0;
    for bit in 0..u64::from(bit_size.min(64)) {
        let position = u64::from(bit_offset) + bit;
        let byte = record.get((position / 8) as usize).copied().unwrap_or(0);
        raw |= u64::from((byte >> (position % 8)) & 1) << bit;
    }
    if signed && bit_size < 64 && raw & (1 << (bit_size - 1)) != 0 {
        (raw | (!0_u64 << bit_size)) as i64
    } else {
        raw as i64
    }
}

/// Decodes one scalar integer field of a record.
///
/// # Arguments
///
/// * `record` - Raw bytes of one record.
/// * `fields` - The field storage descriptors.
/// * `pallets` - Pallet bytes keyed by column.
/// * `column` - Column to decode.
/// * `signed_pallet` - Whether pallet entries are signed.
///
/// # Returns
///
/// The value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] for a bad column, a missing pallet or an unsupported storage type.
fn read_scalar_int(
    record: &[u8],
    fields: &[FieldStorage],
    pallets: &BTreeMap<usize, &[u8]>,
    column: usize,
    signed_pallet: bool,
) -> Result<i64> {
    let field = fields.get(column).ok_or_else(|| {
        format_error(format!(
            "WDC5 column index {column} out of range (have {} descriptors)",
            fields.len()
        ))
    })?;
    if field.storage_type == STORAGE_COMMON {
        return Ok(i64::from(field.val1));
    }
    let signed = field.storage_type == STORAGE_BITPACKED_SIGNED;
    let raw = read_bits(
        record,
        field.field_offset_bits,
        field.field_size_bits,
        signed,
    );
    if field.storage_type == STORAGE_PALLET {
        let pallet = pallets.get(&column).ok_or_else(|| {
            format_error(format!(
                "WDC5 pallet index {raw} out of bounds for column {column}"
            ))
        })?;
        let offset = usize::try_from(raw.saturating_mul(4)).unwrap_or(usize::MAX);
        let bytes = pallet.get(offset..offset + 4).ok_or_else(|| {
            format_error(format!(
                "WDC5 pallet index {raw} out of bounds for column {column}"
            ))
        })?;
        let value = u32::from_le_bytes(bytes.first_chunk::<4>().copied().unwrap_or_default());
        return Ok(if signed_pallet {
            i64::from(value as i32)
        } else {
            i64::from(value)
        });
    }
    if matches!(
        field.storage_type,
        0 | STORAGE_BITPACKED | STORAGE_BITPACKED_SIGNED
    ) {
        return Ok(raw);
    }
    Err(format_error(format!(
        "Unsupported WDC5 storage_type={} on column {column}",
        field.storage_type
    )))
}

/// Parses `UiMapAssignment.db2` into typed rows.
///
/// # Arguments
///
/// * `data` - The decoded file bytes.
///
/// # Returns
///
/// Every row of the unencrypted sections.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the file is truncated, lacks the magic or has an incompatible layout.
pub fn parse_uimap_assignment_db2(data: &[u8]) -> Result<Vec<UiMapAssignment>> {
    let min_header_len = MAIN_HEADER_OFFSET + MAIN_HEADER_BYTES;
    if data.len() < min_header_len {
        return Err(format_error(format!(
            "UiMapAssignment.db2 truncated: {} bytes < {min_header_len}",
            data.len()
        )));
    }
    if data.get(..4) != Some(WDC5_MAGIC) {
        return Err(format_error(format!(
            "Expected WDC5 magic in UiMapAssignment.db2, got {:?}",
            data.get(..4).unwrap_or_default()
        )));
    }

    let field_count = read_u32(data, MAIN_HEADER_OFFSET + HEADER_FIELD_COUNT)?;
    let record_size = read_u32(data, MAIN_HEADER_OFFSET + HEADER_RECORD_SIZE)?;
    let layout_hash = read_u32(data, MAIN_HEADER_OFFSET + HEADER_LAYOUT_HASH)?;
    if layout_hash != UIMAP_ASSIGNMENT_LAYOUT_HASH {
        return Err(format_error(format!(
            "UiMapAssignment.db2 layout hash {layout_hash:#010X} is not the supported {UIMAP_ASSIGNMENT_LAYOUT_HASH:#010X}"
        )));
    }
    let fsi_size = read_u32(data, MAIN_HEADER_OFFSET + HEADER_FSI_SIZE)?;
    let pallet_size = read_u32(data, MAIN_HEADER_OFFSET + HEADER_PALLET_SIZE)?;
    let section_count = read_u32(data, MAIN_HEADER_OFFSET + HEADER_SECTION_COUNT)?;
    if record_size < 40 {
        return Err(format_error(format!(
            "UiMapAssignment.db2 record_size={record_size} is smaller than 40 bytes"
        )));
    }

    let mut offset = min_header_len;
    let sections_end = offset + section_count as usize * SECTION_HEADER_BYTES;
    if sections_end > data.len() {
        return Err(format_error(
            "UiMapAssignment.db2 truncated in section headers",
        ));
    }
    let mut sections = Vec::with_capacity(section_count as usize);
    for _ in 0..section_count {
        sections.push(Section {
            tact_key_hash: read_u64(data, offset)?,
            file_offset: read_u32(data, offset + 8)?,
            record_count: read_u32(data, offset + 12)?,
        });
        offset += SECTION_HEADER_BYTES;
    }

    offset += field_count as usize * FIELD_INFO_BYTES;
    if offset + fsi_size as usize + pallet_size as usize > data.len() {
        return Err(format_error(
            "UiMapAssignment.db2 truncated in field storage info or pallet data",
        ));
    }
    let field_storage_count = fsi_size as usize / FIELD_STORAGE_INFO_BYTES;
    if field_storage_count < 8 {
        return Err(format_error(format!(
            "UiMapAssignment.db2 has only {field_storage_count} field descriptors, expected at least 8"
        )));
    }
    let mut fields = Vec::with_capacity(field_storage_count);
    for index in 0..field_storage_count {
        let base = offset + index * FIELD_STORAGE_INFO_BYTES;
        fields.push(FieldStorage {
            field_offset_bits: read_u16(data, base)?,
            field_size_bits: read_u16(data, base + 2)?,
            additional_data_size: read_u32(data, base + 4)?,
            storage_type: read_u32(data, base + 8)?,
            val1: read_u32(data, base + 12)?,
        });
    }
    offset += fsi_size as usize;

    let mut pallets: BTreeMap<usize, &[u8]> = BTreeMap::new();
    let mut pallet_offset = offset;
    for (column, field) in fields.iter().enumerate() {
        if matches!(field.storage_type, STORAGE_PALLET | STORAGE_PALLET_ARRAY) {
            let end = pallet_offset + field.additional_data_size as usize;
            let pallet = data.get(pallet_offset..end).ok_or_else(|| {
                format_error(format!(
                    "UiMapAssignment.db2 pallet for column {column} exceeds file size"
                ))
            })?;
            pallets.insert(column, pallet);
            pallet_offset = end;
        }
    }

    let mut rows = Vec::new();
    for section in sections {
        if section.tact_key_hash != 0 {
            continue;
        }
        let section_end =
            section.file_offset as usize + section.record_count as usize * record_size as usize;
        if section_end > data.len() {
            return Err(format_error(
                "UiMapAssignment.db2 section records exceed file size",
            ));
        }
        for record_index in 0..section.record_count {
            let start = section.file_offset as usize + record_index as usize * record_size as usize;
            let record = &data[start..start + record_size as usize];
            rows.push(UiMapAssignment {
                assignment_id: read_scalar_int(record, &fields, &pallets, 3, false)?,
                ui_map_id: read_scalar_int(record, &fields, &pallets, 4, false)?,
                map_id: read_scalar_int(record, &fields, &pallets, 6, true)?,
                area_id: read_scalar_int(record, &fields, &pallets, 7, false)?,
                ui_min: (read_f32(record, 0)?, read_f32(record, 4)?),
                ui_max: (read_f32(record, 8)?, read_f32(record, 12)?),
                min_x: read_f32(record, 16)?,
                min_y: read_f32(record, 20)?,
                min_z: read_f32(record, 24)?,
                max_x: read_f32(record, 28)?,
                max_y: read_f32(record, 32)?,
                max_z: read_f32(record, 36)?,
            });
        }
    }
    Ok(rows)
}

/// Indexes the full-frame zone assignments by `UiMapID`.
///
/// Skips the Azeroth world map, sub-rectangle overlays, degenerate regions and maps outside the allow-list.
///
/// # Arguments
///
/// * `rows` - Parsed rows.
/// * `allowed_map_ids` - Continent map ids to keep; `None` keeps every map.
///
/// # Returns
///
/// The first row of each `UiMapID`.
#[must_use]
pub fn index_zone_assignments(
    rows: &[UiMapAssignment],
    allowed_map_ids: Option<&BTreeSet<i64>>,
) -> BTreeMap<i64, UiMapAssignment> {
    let mut indexed = BTreeMap::new();
    for row in rows {
        if row.ui_map_id == WORLD_UIMAP_ID {
            continue;
        }
        if allowed_map_ids.is_some_and(|allowed| !allowed.contains(&row.map_id)) {
            continue;
        }
        if row.ui_min != (0.0, 0.0) || row.ui_max != (1.0, 1.0) {
            continue;
        }
        if row.max_x <= row.min_x || row.max_y <= row.min_y {
            continue;
        }
        indexed.entry(row.ui_map_id).or_insert(*row);
    }
    indexed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pct_to_wow_maps_south_to_north() {
        let row = UiMapAssignment {
            assignment_id: 1,
            ui_map_id: 2,
            map_id: 0,
            area_id: 0,
            ui_min: (0.0, 0.0),
            ui_max: (1.0, 1.0),
            min_x: 0.0,
            min_y: 0.0,
            min_z: 0.0,
            max_x: 100.0,
            max_y: 200.0,
            max_z: 0.0,
        };
        assert_eq!(row.pct_to_wow_coords(0.0, 0.0), (100.0, 200.0));
        assert_eq!(row.pct_to_wow_coords(100.0, 100.0), (0.0, 0.0));
    }

    #[test]
    fn a_truncated_file_is_rejected() {
        assert!(parse_uimap_assignment_db2(b"WDC5").is_err());
    }
}
