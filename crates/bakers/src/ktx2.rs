//! KTX2 container writer with per-level Zstd supercompression.
//!
//! The layout follows the KTX 2.0 specification and the foliage repack of the Python importer:
//! - an 80-byte header: identifier, `vkFormat`, `typeSize`, width, height, depth (0), layer count, face count (1),
//!   level count, `supercompressionScheme` (2, Zstd), and the offsets and lengths of the data format descriptor, the
//!   key/value data and the supercompression global data (empty);
//! - the level index, one `(byteOffset, byteLength, uncompressedByteLength)` triple of `u64` per level, base level first;
//! - the data format descriptor, the key/value data, then the level payloads stored smallest level first.
//!
//! The writer does not encode texels. The caller supplies the already encoded payload of every level (UASTC blocks
//! for the world imagery) together with its data format descriptor. Encoders are deterministic, so the same input gives
//! the same bytes.

use crate::error::EncodeError;

/// The twelve identifier bytes that open every KTX 2.0 file.
pub const KTX2_IDENTIFIER: [u8; 12] = [
    0xAB, b'K', b'T', b'X', b' ', b'2', b'0', 0xBB, b'\r', b'\n', 0x1A, b'\n',
];

/// `supercompressionScheme` value for Zstandard.
pub const SUPERCOMPRESSION_ZSTD: u32 = 2;

/// Key of the metadata entry that names the writer of the file.
pub const KTX_WRITER_KEY: &[u8] = b"KTXwriter";

/// Writer identifier used by [`encode_zstd`] when the caller does not name one.
pub const DEFAULT_WRITER_ID: &str = "wowmap-import";

/// Value written under [`KTX_WRITER_KEY`] by [`encode_zstd`] (NUL-terminated, as libktx writes it).
///
/// Equal to [`writer_value`]`(`[`DEFAULT_WRITER_ID`]`)`.
pub const KTX_WRITER_VALUE: &[u8] = b"wowmap-import\0";

const HEADER_LEN: usize = 80;
const LEVEL_INDEX_ENTRY_LEN: usize = 24;
/// Default Zstandard level of the importer, the level the Python foliage repack uses.
pub const DEFAULT_ZSTD_LEVEL: i32 = 19;

/// One image to encode: its format fields, the level payloads and its metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ktx2Image {
    /// Vulkan format value (`vkFormat`). Use 0 (`VK_FORMAT_UNDEFINED`) for Basis UASTC payloads.
    pub vk_format: u32,
    /// Size of one component in bytes (`typeSize`). Use 1 for block-compressed data.
    pub type_size: u32,
    /// Width of the base level in texels.
    pub width: u32,
    /// Height of the base level in texels.
    pub height: u32,
    /// Number of array layers. Use 1 for a single image.
    pub layers: u32,
    /// Level payloads, base level first. Each payload holds every layer of that level.
    pub levels: Vec<Vec<u8>>,
    /// The data format descriptor, stored verbatim.
    pub data_format_descriptor: Vec<u8>,
    /// Key/value pairs of the file metadata, in order. `KTXwriter` is added or replaced by the writer.
    pub key_values: Vec<(Vec<u8>, Vec<u8>)>,
}

/// Encodes a KTX2 file with one Zstd frame per level, naming the writer [`DEFAULT_WRITER_ID`].
///
/// The `KTXwriter` entry is set to the default writer. Every other metadata entry is kept.
///
/// # Arguments
///
/// * `image` - The image to encode.
/// * `zstd_level` - Zstandard compression level, 1 to 22. The default used by the importer is 19.
///
/// # Returns
///
/// The complete KTX2 file bytes.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when there are no levels or layers, a level does not hold a whole number of
/// layers, the level count does not fit in `u32`, or the Zstd level is out of range. Returns [`EncodeError::Zstd`] when
/// compression fails.
pub fn encode_zstd(image: &Ktx2Image, zstd_level: i32) -> Result<Vec<u8>, EncodeError> {
    encode_zstd_as(image, zstd_level, DEFAULT_WRITER_ID)
}

/// Encodes a KTX2 file with one Zstd frame per level, naming the given writer in `KTXwriter`.
///
/// The `KTXwriter` entry is set to `writer` followed by a NUL byte (see [`writer_value`]). Every other metadata entry
/// is kept. The foliage repack passes `wowmap-import foliage-repack`, which the Python importer writes byte for byte.
///
/// # Arguments
///
/// * `image` - The image to encode.
/// * `zstd_level` - Zstandard compression level, 1 to 22.
/// * `writer` - Writer identifier without its NUL terminator; must not contain a NUL byte.
///
/// # Returns
///
/// The complete KTX2 file bytes.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when there are no levels or layers, a level does not hold a whole number of
/// layers, the level count does not fit in `u32`, the Zstd level is out of range, or `writer` contains a NUL byte.
/// Returns [`EncodeError::Zstd`] when compression fails.
pub fn encode_zstd_as(
    image: &Ktx2Image,
    zstd_level: i32,
    writer: &str,
) -> Result<Vec<u8>, EncodeError> {
    if writer.as_bytes().contains(&0) {
        return Err(EncodeError::InvalidInput(
            "a KTX2 writer identifier contains a NUL byte".to_owned(),
        ));
    }
    if !(1..=22).contains(&zstd_level) {
        return Err(EncodeError::InvalidInput(format!(
            "zstd level must be between 1 and 22, got {zstd_level}"
        )));
    }
    if image.layers < 1 || image.levels.is_empty() {
        return Err(EncodeError::InvalidInput(
            "a KTX2 image needs at least one layer and one level".to_owned(),
        ));
    }
    for (level, payload) in image.levels.iter().enumerate() {
        if payload.len() % image.layers as usize != 0 {
            return Err(EncodeError::InvalidInput(format!(
                "level {level} is {} bytes, not a multiple of {} layers",
                payload.len(),
                image.layers
            )));
        }
    }
    let level_count = u32::try_from(image.levels.len())
        .map_err(|_| EncodeError::InvalidInput("too many levels for a KTX2 header".to_owned()))?;

    let compressed: Vec<Vec<u8>> = image
        .levels
        .iter()
        .map(|payload| zstd::bulk::compress(payload, zstd_level).map_err(EncodeError::Zstd))
        .collect::<Result<_, _>>()?;
    let key_values = with_writer_metadata(&image.key_values, &writer_value(writer));
    let kvd = encode_key_values(&key_values)?;

    let level_count_usize = image.levels.len();
    let dfd_offset = HEADER_LEN + level_count_usize * LEVEL_INDEX_ENTRY_LEN;
    let kvd_offset = align4(dfd_offset + image.data_format_descriptor.len());
    let data_start = align4(kvd_offset + kvd.len());

    // Levels are stored smallest first in the file; the index stays base first.
    let mut offsets = vec![0usize; level_count_usize];
    let mut cursor = data_start;
    for level in (0..level_count_usize).rev() {
        offsets[level] = cursor;
        cursor += compressed[level].len();
    }

    let mut out = Vec::with_capacity(cursor);
    out.extend_from_slice(&KTX2_IDENTIFIER);
    let header_words = [
        image.vk_format,
        image.type_size,
        image.width,
        image.height,
        0,
        image.layers,
        1,
        level_count,
        SUPERCOMPRESSION_ZSTD,
        to_u32(dfd_offset)?,
        to_u32(image.data_format_descriptor.len())?,
        to_u32(kvd_offset)?,
        to_u32(kvd.len())?,
    ];
    for word in header_words {
        out.extend_from_slice(&word.to_le_bytes());
    }
    out.extend_from_slice(&0u64.to_le_bytes()); // supercompression global data offset
    out.extend_from_slice(&0u64.to_le_bytes()); // supercompression global data length
    for level in 0..level_count_usize {
        out.extend_from_slice(&(offsets[level] as u64).to_le_bytes());
        out.extend_from_slice(&(compressed[level].len() as u64).to_le_bytes());
        out.extend_from_slice(&(image.levels[level].len() as u64).to_le_bytes());
    }
    out.extend_from_slice(&image.data_format_descriptor);
    out.resize(kvd_offset, 0);
    out.extend_from_slice(&kvd);
    out.resize(data_start, 0);
    for level in (0..level_count_usize).rev() {
        out.extend_from_slice(&compressed[level]);
    }
    Ok(out)
}

/// Returns the `KTXwriter` value for a writer identifier: the identifier followed by a NUL byte.
///
/// # Arguments
///
/// * `writer` - Writer identifier without its NUL terminator.
///
/// # Returns
///
/// The NUL-terminated value bytes, as libktx writes them.
#[must_use]
pub fn writer_value(writer: &str) -> Vec<u8> {
    let mut value = Vec::with_capacity(writer.len() + 1);
    value.extend_from_slice(writer.as_bytes());
    value.push(0);
    value
}

/// Returns the key/value pairs with `KTXwriter` set to the given writer value.
///
/// An existing `KTXwriter` entry is replaced in place. Otherwise one is appended. Every other entry is kept.
///
/// # Arguments
///
/// * `entries` - The metadata pairs of the image.
/// * `writer_value` - The NUL-terminated `KTXwriter` value, see [`writer_value`].
///
/// # Returns
///
/// The updated pairs.
fn with_writer_metadata(
    entries: &[(Vec<u8>, Vec<u8>)],
    writer_value: &[u8],
) -> Vec<(Vec<u8>, Vec<u8>)> {
    let mut updated: Vec<(Vec<u8>, Vec<u8>)> = entries
        .iter()
        .map(|(key, value)| {
            if key.as_slice() == KTX_WRITER_KEY {
                (key.clone(), writer_value.to_vec())
            } else {
                (key.clone(), value.clone())
            }
        })
        .collect();
    if !entries
        .iter()
        .any(|(key, _)| key.as_slice() == KTX_WRITER_KEY)
    {
        updated.push((KTX_WRITER_KEY.to_vec(), writer_value.to_vec()));
    }
    updated
}

/// Serializes key/value pairs into KTX2 key/value data.
///
/// Each entry is a `u32` length of `key + NUL + value`, the key, a NUL byte, the value, then zero padding to four bytes.
///
/// # Arguments
///
/// * `entries` - The pairs to serialize.
///
/// # Returns
///
/// The key/value data section.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when an entry is too long for its `u32` length or contains a NUL byte in its
/// key.
fn encode_key_values(entries: &[(Vec<u8>, Vec<u8>)]) -> Result<Vec<u8>, EncodeError> {
    let mut out = Vec::new();
    for (key, value) in entries {
        if key.contains(&0) {
            return Err(EncodeError::InvalidInput(
                "a metadata key contains a NUL byte".to_owned(),
            ));
        }
        let length = key.len() + 1 + value.len();
        let length_u32 = u32::try_from(length)
            .map_err(|_| EncodeError::InvalidInput("a metadata entry is too long".to_owned()))?;
        out.extend_from_slice(&length_u32.to_le_bytes());
        out.extend_from_slice(key);
        out.push(0);
        out.extend_from_slice(value);
        let padded = align4(out.len());
        out.resize(padded, 0);
    }
    Ok(out)
}

/// Rounds a byte offset up to the next multiple of four.
///
/// # Arguments
///
/// * `value` - The offset to round.
///
/// # Returns
///
/// The smallest multiple of four that is not less than `value`.
fn align4(value: usize) -> usize {
    value.div_ceil(4) * 4
}

/// Converts a size to the `u32` the header uses.
///
/// # Arguments
///
/// * `value` - The size or offset.
///
/// # Returns
///
/// The value as `u32`.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when the value does not fit in `u32`.
fn to_u32(value: usize) -> Result<u32, EncodeError> {
    u32::try_from(value)
        .map_err(|_| EncodeError::InvalidInput(format!("{value} does not fit in a KTX2 u32 field")))
}
