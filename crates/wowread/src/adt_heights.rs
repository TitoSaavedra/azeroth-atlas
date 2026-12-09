//! Terrain heights and holes of a root ADT file, read from its `MCNK` chunks.
//!
//! Port of the root-file parsers `parse_root_heights` and `parse_root_holes` of the Python importer (`hd_bake.py`).
//! A root ADT holds 256 `MCNK` chunks in file order. Each chunk covers a 64 x 64 block of the 1024 x 1024 height grid.
//! Its 145 `MCVT` vertex heights are offsets from the chunk's `base_z`. They are interpolated onto the block from the
//! 9 x 9 outer and 8 x 8 inner vertex grid. The hole mask comes from the `MCNK` header: 8 x 8 bits when the high
//! resolution flag is set, 4 x 4 bits otherwise.
//!
//! Top-level chunks and sub-chunks are walked lazily by [`LazyChunks`]. A malformed chunk is reported only when the walk
//! reaches it, as Python's generator does, so a walk that stops early never sees the damage behind it.

use crate::chunk::{CHUNK_HEADER_LEN, Chunk};
use crate::error::{Result, format_error};

/// Side of the height grid of one root ADT, in samples.
pub const HD_ADT_SIZE: usize = 1024;

/// Number of `MCNK` chunks in one root ADT.
const CHUNK_COUNT: usize = 256;

/// Chunks per row of one ADT.
const CHUNKS_PER_SIDE: usize = 16;

/// Side of one chunk's block in the height grid, in samples.
const CHUNK_PX: usize = 64;

/// Size in bytes of the `MCNK` header, which precedes the chunk's sub-chunks.
const MCNK_HEADER_SIZE: usize = 0x80;

/// Offset of the `flags` field in the `MCNK` header.
const MCNK_FLAGS_OFFSET: usize = 0x00;

/// Flag of `MCNK.flags` that selects the 8 x 8 high resolution hole mask.
const MCNK_FLAG_HIGH_RES_HOLES: u32 = 0x0001_0000;

/// Offset of the 64-bit high resolution hole mask in the `MCNK` header.
const MCNK_HOLES_HIGH_RES_OFFSET: usize = 0x14;

/// Offset of the 16-bit low resolution hole mask in the `MCNK` header.
const MCNK_HOLES_LOW_RES_OFFSET: usize = 0x3C;

/// Offset of `base_z`, the chunk's altitude baseline, in the `MCNK` header.
const MCNK_POS_Z_OFFSET: usize = 0x70;

/// Vertices of one chunk's `MCVT`: 9 x 9 outer plus 8 x 8 inner.
const VERTEX_COUNT: usize = 145;

/// Size in bytes of one chunk's `MCVT` (145 `f32` values).
const MCVT_BYTES: usize = VERTEX_COUNT * 4;

/// Weight of the midpoints between two neighbouring vertices of the interpolation grid.
const HALF: f32 = 0.5;

/// The `f32` constant one, written once so the interpolation reads like the Python source.
const ONE: f32 = 1.0;

/// A lazy walk over the top-level chunks of a file, or over the sub-chunks of a chunk payload.
///
/// Each step parses one chunk header. The walk stops after the first error, which it yields once.
#[derive(Debug, Clone)]
pub struct LazyChunks<'a> {
    /// Bytes being walked.
    data: &'a [u8],
    /// Offset of the next chunk header.
    position: usize,
    /// Set after an error, so the walk ends.
    failed: bool,
}

impl<'a> LazyChunks<'a> {
    /// Starts a walk over the chunks of `data`.
    ///
    /// # Arguments
    ///
    /// * `data` - The bytes to walk: a whole file or the payload of a chunk.
    ///
    /// # Returns
    ///
    /// A walk positioned at the first chunk.
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, position: 0, failed: false }
    }

    /// Parses the chunk header at the current position and advances past its payload.
    ///
    /// # Returns
    ///
    /// The chunk, with its ID in readable order.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when the header is truncated or the payload runs past the end of the data.
    fn next_chunk(&mut self) -> Result<Chunk<'a>> {
        let position = self.position;
        let header_end = position + CHUNK_HEADER_LEN;
        let header = self.data.get(position..header_end).ok_or_else(|| format_error("chunk header is truncated"))?;
        let raw_id = [header[0], header[1], header[2], header[3]];
        let size = usize::try_from(u32::from_le_bytes([header[4], header[5], header[6], header[7]]))
            .map_err(|_| format_error("chunk size does not fit in memory"))?;
        let end = header_end
            .checked_add(size)
            .filter(|end| *end <= self.data.len())
            .ok_or_else(|| format_error("chunk runs past the end of the data"))?;
        let payload = self.data.get(header_end..end).ok_or_else(|| format_error("chunk runs past the end of the data"))?;
        self.position = end;
        Ok(Chunk { id: [raw_id[3], raw_id[2], raw_id[1], raw_id[0]], payload })
    }
}

impl<'a> Iterator for LazyChunks<'a> {
    type Item = Result<Chunk<'a>>;

    /// Yields the next chunk, or the error that stops the walk.
    ///
    /// # Returns
    ///
    /// `None` at the end of the data, or after an error has been yielded.
    fn next(&mut self) -> Option<Self::Item> {
        if self.failed || self.position >= self.data.len() {
            return None;
        }
        match self.next_chunk() {
            Ok(chunk) => Some(Ok(chunk)),
            Err(error) => {
                self.failed = true;
                Some(Err(error))
            }
        }
    }
}

/// Returns the payload of the first chunk with `id`, reading lazily so that later damage is not reached.
///
/// # Arguments
///
/// * `data` - The complete file bytes.
/// * `id` - The readable chunk ID to look for, for example `*b"MH2O"`.
///
/// # Returns
///
/// The payload slice, or `None` when no chunk before the end has that ID.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a chunk header before the match is malformed.
pub(crate) fn first_payload<'a>(data: &'a [u8], id: [u8; 4]) -> Result<Option<&'a [u8]>> {
    for chunk in LazyChunks::new(data) {
        let chunk = chunk?;
        if chunk.id == id {
            return Ok(Some(chunk.payload));
        }
    }
    Ok(None)
}

/// Reads `N` bytes at `at`, failing with a format error when the slice is too short.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first byte.
///
/// # Returns
///
/// The bytes as an array.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than `N` bytes are available at `at`.
pub(crate) fn read_array<const N: usize>(data: &[u8], at: usize) -> Result<[u8; N]> {
    data.get(at..at + N)
        .and_then(|bytes| <[u8; N]>::try_from(bytes).ok())
        .ok_or_else(|| format_error(format!("need {N} bytes at offset {at}, have {}", data.len())))
}

/// Reads a little-endian `f32` at `at`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first byte.
///
/// # Returns
///
/// The decoded value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than four bytes are available at `at`.
pub(crate) fn read_f32(data: &[u8], at: usize) -> Result<f32> {
    Ok(f32::from_le_bytes(read_array::<4>(data, at)?))
}

/// Parses the 1024 x 1024 terrain height map of a root ADT, in yards.
///
/// Each `MCNK` chunk contributes a 64 x 64 block. The block is interpolated from the chunk's `MCVT` offsets added to
/// its `base_z`. When the chunk has no usable `MCVT`, the block is flat at `base_z`.
///
/// # Arguments
///
/// * `root` - The bytes of the root `.adt` file.
///
/// # Returns
///
/// `HD_ADT_SIZE * HD_ADT_SIZE` heights in yards, row-major (`index = y * 1024 + x`).
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk framing is malformed, an `MCNK` header is truncated, or the
/// file does not hold exactly 256 `MCNK` chunks.
pub fn parse_root_heights(root: &[u8]) -> Result<Vec<f32>> {
    let mut heights = vec![0.0_f32; HD_ADT_SIZE * HD_ADT_SIZE];
    let mut chunk_idx = 0usize;
    for chunk in LazyChunks::new(root) {
        let chunk = chunk?;
        if chunk.id != *b"MCNK" {
            continue;
        }
        let payload = chunk.payload;
        if payload.len() < MCNK_HEADER_SIZE {
            return Err(format_error(format!(
                "root MCNK payload is {} bytes, expected at least {MCNK_HEADER_SIZE}",
                payload.len()
            )));
        }
        if chunk_idx >= CHUNK_COUNT {
            chunk_idx += 1;
            continue;
        }

        let base_z = read_f32(payload, MCNK_POS_Z_OFFSET)?;
        let block = chunk_block_heights(payload, base_z)?;
        let chunk_y = chunk_idx / CHUNKS_PER_SIDE;
        let chunk_x = chunk_idx % CHUNKS_PER_SIDE;
        for (row, line) in block.chunks_exact(CHUNK_PX).enumerate() {
            let start = (chunk_y * CHUNK_PX + row) * HD_ADT_SIZE + chunk_x * CHUNK_PX;
            if let Some(destination) = heights.get_mut(start..start + CHUNK_PX) {
                destination.copy_from_slice(line);
            }
        }
        chunk_idx += 1;
    }

    if chunk_idx != CHUNK_COUNT {
        return Err(format_error(format!("root .adt has {chunk_idx} MCNK chunks, expected {CHUNK_COUNT}")));
    }
    Ok(heights)
}

/// Builds the 64 x 64 height block of one chunk from its first usable `MCVT` sub-chunk.
///
/// # Arguments
///
/// * `payload` - The `MCNK` payload, header included.
/// * `base_z` - The chunk's altitude baseline, added to every `MCVT` offset.
///
/// # Returns
///
/// `CHUNK_PX * CHUNK_PX` heights in yards, row-major. Flat at `base_z` when no `MCVT` of at least 580 bytes exists.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a sub-chunk header is malformed before the `MCVT` is found.
fn chunk_block_heights(payload: &[u8], base_z: f32) -> Result<Vec<f32>> {
    for sub in LazyChunks::new(&payload[MCNK_HEADER_SIZE..]) {
        let sub = sub?;
        if sub.id == *b"MCVT" && sub.payload.len() >= MCVT_BYTES {
            let vertices = (0..VERTEX_COUNT)
                .map(|index| read_f32(sub.payload, index * 4).map(|offset| base_z + offset))
                .collect::<Result<Vec<f32>>>()?;
            return Ok(interpolate_145_to_64(&vertices));
        }
    }
    Ok(vec![base_z; CHUNK_PX * CHUNK_PX])
}

/// Interpolates the 145 vertex heights of one chunk onto its 64 x 64 block.
///
/// The 9 x 9 outer and 8 x 8 inner vertices sit on a 17 x 17 grid. The edge midpoints are the average of their two
/// neighbours, then each of the 64 x 64 samples is bilinearly interpolated from the four surrounding grid points.
///
/// # Arguments
///
/// * `values` - The 145 vertex heights in `MCVT` order: outer row `r` at `r * 17 + c`, inner row `r` at `r * 17 + 9 + c`.
///
/// # Returns
///
/// `CHUNK_PX * CHUNK_PX` heights, row-major.
fn interpolate_145_to_64(values: &[f32]) -> Vec<f32> {
    let mut grid = [[0.0_f32; 17]; 17];
    for row in 0..9 {
        for col in 0..9 {
            grid[2 * row][2 * col] = values[row * 17 + col];
        }
    }
    for row in 0..8 {
        for col in 0..8 {
            grid[2 * row + 1][2 * col + 1] = values[row * 17 + 9 + col];
        }
    }
    for row in (0..17).step_by(2) {
        for col in (1..16).step_by(2) {
            grid[row][col] = HALF * (grid[row][col - 1] + grid[row][col + 1]);
        }
    }
    for row in (1..16).step_by(2) {
        for col in (0..17).step_by(2) {
            grid[row][col] = HALF * (grid[row - 1][col] + grid[row + 1][col]);
        }
    }

    let samples: Vec<(usize, f32)> = (0..CHUNK_PX).map(sample).collect();
    let mut block = Vec::with_capacity(CHUNK_PX * CHUNK_PX);
    for &(y0, fy) in &samples {
        let y1 = y0 + 1;
        for &(x0, fx) in &samples {
            let x1 = x0 + 1;
            let top = grid[y0][x0] * (ONE - fx) + grid[y0][x1] * fx;
            let bottom = grid[y1][x0] * (ONE - fx) + grid[y1][x1] * fx;
            block.push(top * (ONE - fy) + bottom * fy);
        }
    }
    block
}

/// Returns the lower grid index and the fraction of one 64-sample axis position on the 17-point grid.
///
/// The Python importer samples at `(i + 0.5) * 16 / 64`. Those values are exact in `f32`, so this function returns the same
/// integer part and fraction by integer arithmetic.
///
/// # Arguments
///
/// * `index` - Sample index, `0..64`.
///
/// # Returns
///
/// The lower grid index (`0..=15`) and the fraction in `[0, 1)`, a multiple of one eighth.
fn sample(index: usize) -> (usize, f32) {
    let base = index / 4;
    let within = u16::try_from((index % 4) * 2 + 1).unwrap_or(0);
    (base, f32::from(within) * 0.125)
}

/// Parses the 1024 x 1024 terrain hole mask of a root ADT.
///
/// Chunks with the high resolution flag carry an 8 x 8 bit mask at `0x14`, one bit per 8 x 8 pixel block. The others
/// carry a 4 x 4 bit mask at `0x3C`, one bit per 16 x 16 pixel block. Bits are read in little-endian order, bit
/// `row * side + column` for row `row` and column `column`.
///
/// # Arguments
///
/// * `root` - The bytes of the root `.adt` file.
///
/// # Returns
///
/// `HD_ADT_SIZE * HD_ADT_SIZE` flags, row-major, `true` where a terrain hole is cut.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk framing is malformed, an `MCNK` header is truncated, or the
/// file does not hold exactly 256 `MCNK` chunks.
pub fn parse_root_holes(root: &[u8]) -> Result<Vec<bool>> {
    let mut holes = vec![false; HD_ADT_SIZE * HD_ADT_SIZE];
    let mut chunk_idx = 0usize;
    for chunk in LazyChunks::new(root) {
        let chunk = chunk?;
        if chunk.id != *b"MCNK" {
            continue;
        }
        let payload = chunk.payload;
        if payload.len() < MCNK_HEADER_SIZE {
            return Err(format_error(format!(
                "root MCNK payload is {} bytes, expected at least {MCNK_HEADER_SIZE}",
                payload.len()
            )));
        }
        if chunk_idx >= CHUNK_COUNT {
            chunk_idx += 1;
            continue;
        }

        let flags = u32::from_le_bytes(read_array::<4>(payload, MCNK_FLAGS_OFFSET)?);
        let high_res = flags & MCNK_FLAG_HIGH_RES_HOLES != 0;
        let (hole_bits, offset, byte_count, grid_side, scale) = if high_res {
            (u64::from_le_bytes(read_array::<8>(payload, MCNK_HOLES_HIGH_RES_OFFSET)?), MCNK_HOLES_HIGH_RES_OFFSET, 8, 8, 8)
        } else {
            (
                u64::from(u16::from_le_bytes(read_array::<2>(payload, MCNK_HOLES_LOW_RES_OFFSET)?)),
                MCNK_HOLES_LOW_RES_OFFSET,
                2,
                4,
                16,
            )
        };

        if hole_bits != 0 {
            let raw = payload.get(offset..offset + byte_count).ok_or_else(|| format_error("MCNK hole mask is truncated"))?;
            let chunk_y = chunk_idx / CHUNKS_PER_SIDE;
            let chunk_x = chunk_idx % CHUNKS_PER_SIDE;
            for py in 0..CHUNK_PX {
                for px in 0..CHUNK_PX {
                    let bit = (py / scale) * grid_side + px / scale;
                    let set = raw.get(bit / 8).is_some_and(|byte| (byte >> (bit % 8)) & 1 == 1);
                    if let Some(cell) = holes.get_mut((chunk_y * CHUNK_PX + py) * HD_ADT_SIZE + chunk_x * CHUNK_PX + px) {
                        *cell = set;
                    }
                }
            }
        }
        chunk_idx += 1;
    }

    if chunk_idx != CHUNK_COUNT {
        return Err(format_error(format!("root .adt has {chunk_idx} MCNK chunks, expected {CHUNK_COUNT}")));
    }
    Ok(holes)
}
