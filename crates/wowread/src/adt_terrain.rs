//! Raw terrain reader of the root `.adt` file: the `MCNK` height (`MCVT`) and hole data that collision baking needs.
//!
//! The reader is pure and keeps the data raw: chunks are placed by their `IndexX`/`IndexY` header fields, never by file
//! order, heights are not resampled, and nothing is subtracted. Flag `0x2` is only reported
//! ([`TerrainChunk::is_impassable`]); no vertex or triangle is dropped because of it.
//!
//! Grid layout of one chunk: 145 vertices, 9 outer rows of 9 and 8 inner rows of 8, stored row by row as 9 outer then
//! 8 inner values (17 per row). Outer vertex `(r, c)` with `r, c` in `0..=8` is `r * 17 + c`; inner vertex `(r, c)`
//! with `r, c` in `0..8` is `r * 17 + 9 + c`. Rows grow south and columns grow east.
//!
//! Triangulation convention: each of the 64 cells holds 4 triangles fanned around its inner vertex `C`, with `NW`,
//! `NE`, `SW`, `SE` the outer corners of the cell:
//!
//! | Fan index | Triangle | Side of the cell |
//! |---|---|---|
//! | 0 | `(C, NE, NW)` | north |
//! | 1 | `(C, NW, SW)` | west |
//! | 2 | `(C, SW, SE)` | south |
//! | 3 | `(C, SE, NE)` | east |
//!
//! In the world frame F (x north, y west, z up) each triangle is counter-clockwise seen from +z.

use crate::bytes::{ChunkIter, bytes_at, le_f32_at, le_u16_at};
use crate::error::{Result, format_error, le_u32_at};
use crate::world_frame::UNIT_YD;

/// Chunk flag `0x2`: a tag reported by the reader, never a reason to remove geometry.
pub const MCNK_FLAG_IMPASS: u32 = 0x2;

/// Chunk flag `0x10000`: the holes are stored as 8 high-resolution bytes at header offset `0x14`.
pub const MCNK_FLAG_HIGH_RES_HOLES: u32 = 0x1_0000;

/// Number of vertices of the `MCVT` grid of one chunk.
pub const MCVT_VERTICES: usize = 145;

/// Number of `MCNK` chunks of a root ADT.
const CHUNK_COUNT: usize = 256;

/// Chunks per side of a root ADT.
const CHUNKS_PER_SIDE: u32 = 16;

/// Size in bytes of the `MCNK` header that precedes the sub-chunks.
const MCNK_HEADER_LEN: usize = 0x80;

/// Minimum payload size of a usable `MCVT` sub-chunk: 145 `f32` values.
const MCVT_PAYLOAD_LEN: usize = MCVT_VERTICES * 4;

/// Vertices per grid row: 9 outer then 8 inner.
const ROW_STRIDE: usize = 17;

/// Outer vertices per grid row.
const OUTER_PER_ROW: usize = 9;

/// Cells per chunk side.
const CELLS_PER_SIDE: u8 = 8;

/// Header offset of the flags.
const OFFSET_FLAGS: usize = 0x00;
/// Header offset of `IndexX`.
const OFFSET_INDEX_X: usize = 0x04;
/// Header offset of `IndexY`.
const OFFSET_INDEX_Y: usize = 0x08;
/// Header offset of the 8 high-resolution hole bytes.
const OFFSET_HOLES_HIGH: usize = 0x14;
/// Header offset of the area id.
const OFFSET_AREA_ID: usize = 0x34;
/// Header offset of the low-resolution holes.
const OFFSET_HOLES_LOW: usize = 0x3C;
/// Header offset of the position (three `f32`).
const OFFSET_POSITION: usize = 0x68;

/// One `MCNK` as read for collision (raw, not resampled).
#[derive(Debug, Clone, PartialEq)]
pub struct TerrainChunk {
    /// Chunk column inside the ADT, `0..16`, growing east (header `0x04`).
    pub index_x: u8,
    /// Chunk row inside the ADT, `0..16`, growing south (header `0x08`).
    pub index_y: u8,
    /// Header flags (header `0x00`), unmodified.
    pub flags: u32,
    /// Area id (header `0x34`), unmodified.
    pub area_id: u32,
    /// Header `0x68`, `0x6C`, `0x70`: F x and F y of the chunk's north-west corner, then base Z.
    pub header_position: [f32; 3],
    /// `MCVT` values (base Z not added); zeros when `has_mcvt` is false.
    pub mcvt: [f32; MCVT_VERTICES],
    /// The 8 high-resolution hole bytes at header `0x14`, used when flag `0x10000` is set.
    pub holes_high: [u8; 8],
    /// The low-resolution hole mask at header `0x3C`, used when flag `0x10000` is clear.
    pub holes_low: u16,
    /// Whether the chunk had a usable `MCVT` (payload of at least 580 bytes).
    pub has_mcvt: bool,
}

impl TerrainChunk {
    /// Tells whether the chunk carries the impassable tag.
    ///
    /// # Returns
    ///
    /// `flags & MCNK_FLAG_IMPASS != 0`.
    #[must_use]
    pub fn is_impassable(&self) -> bool {
        self.flags & MCNK_FLAG_IMPASS != 0
    }

    /// Gives the hole mask per cell with both encodings normalized.
    ///
    /// With flag `0x10000` set, byte `row` bit `col` of the high-resolution bytes is the hole bit of cell
    /// `(row, col)`. Otherwise bit `(row / 2) * 4 + col / 2` (least significant first) of the low-resolution `u16`
    /// covers the 2 x 2 block of cells that contains `(row, col)`.
    ///
    /// # Returns
    ///
    /// A mask whose bit `row * 8 + col` is set when that cell is a hole.
    #[must_use]
    pub fn hole_cells(&self) -> u64 {
        if self.flags & MCNK_FLAG_HIGH_RES_HOLES != 0 {
            return u64::from_le_bytes(self.holes_high);
        }
        let mut mask = 0u64;
        for row in 0..CELLS_PER_SIDE {
            for col in 0..CELLS_PER_SIDE {
                let low_bit = u32::from(row / 2) * 4 + u32::from(col / 2);
                let is_hole = (self.holes_low >> low_bit) & 1 == 1;
                if is_hole {
                    mask |= 1u64 << (u32::from(row) * 8 + u32::from(col));
                }
            }
        }
        mask
    }

    /// Gives the absolute height of one grid vertex.
    ///
    /// # Arguments
    ///
    /// * `vertex` - Grid index in `0..145`. A larger value is a debug assertion; in release it returns base Z.
    ///
    /// # Returns
    ///
    /// Base Z plus the `MCVT` value of `vertex`.
    #[must_use]
    pub fn height(&self, vertex: usize) -> f32 {
        debug_assert!(vertex < MCVT_VERTICES, "vertex {vertex} is outside 0..145");
        let base_z = self.header_position[2];
        self.checked_height(vertex).unwrap_or(base_z)
    }

    /// Gives the absolute height of one grid vertex, or `None` outside the grid.
    ///
    /// # Arguments
    ///
    /// * `vertex` - Grid index.
    ///
    /// # Returns
    ///
    /// Base Z plus the `MCVT` value of `vertex`, or `None` when `vertex` is 145 or more.
    fn checked_height(&self, vertex: usize) -> Option<f32> {
        let base_z = self.header_position[2];
        self.mcvt.get(vertex).map(|value| base_z + value)
    }
}

/// The 256 chunks of one root ADT, indexed `index_y * 16 + index_x`.
#[derive(Debug, Clone, PartialEq)]
pub struct AdtTerrain {
    /// The chunks, placed by their index: `chunks[index_y * 16 + index_x]`.
    pub chunks: Vec<TerrainChunk>,
    /// Number of chunks whose file position differs from their index position.
    pub file_order_mismatches: u16,
    /// Number of chunks without a usable `MCVT`, flat at base Z.
    pub chunks_without_mcvt: u16,
}

impl AdtTerrain {
    /// Gives the area id of every chunk.
    ///
    /// # Returns
    ///
    /// The area ids indexed by `index_y * 16 + index_x`, unmodified.
    #[must_use]
    pub fn area_ids(&self) -> [u32; 256] {
        let mut ids = [0u32; CHUNK_COUNT];
        for (slot, chunk) in ids.iter_mut().zip(&self.chunks) {
            *slot = chunk.area_id;
        }
        ids
    }
}

/// Reads the raw terrain of a root ADT.
///
/// # Arguments
///
/// * `root_adt` - The complete root `.adt` file bytes.
///
/// # Returns
///
/// The 256 chunks placed by index, with the file-order and missing-`MCVT` counters.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] for malformed framing, a chunk count other than 256, an `MCNK` header
/// shorter than 128 bytes, an `IndexX` or `IndexY` of 16 or more, or a missing or duplicated `(IndexX, IndexY)`.
pub fn parse_adt_terrain(root_adt: &[u8]) -> Result<AdtTerrain> {
    let mut slots: Vec<Option<TerrainChunk>> = vec![None; CHUNK_COUNT];
    let mut seen = 0usize;
    let mut file_order_mismatches = 0u16;
    let mut chunks_without_mcvt = 0u16;
    for chunk in ChunkIter::new(root_adt) {
        let chunk = chunk?;
        if &chunk.id != b"MCNK" {
            continue;
        }
        if seen >= CHUNK_COUNT {
            return Err(format_error("root .adt has more than 256 MCNK chunks"));
        }
        let parsed = parse_mcnk(chunk.payload)?;
        let slot = usize::from(parsed.index_y) * 16 + usize::from(parsed.index_x);
        if slots[slot].is_some() {
            return Err(format_error(format!(
                "MCNK index ({}, {}) occurs twice",
                parsed.index_x, parsed.index_y
            )));
        }
        if slot != seen {
            file_order_mismatches += 1;
        }
        if !parsed.has_mcvt {
            chunks_without_mcvt += 1;
        }
        slots[slot] = Some(parsed);
        seen += 1;
    }
    if seen != CHUNK_COUNT {
        return Err(format_error(format!(
            "root .adt has {seen} MCNK chunks, expected {CHUNK_COUNT}"
        )));
    }
    let chunks: Vec<TerrainChunk> = slots.into_iter().flatten().collect();
    debug_assert_eq!(chunks.len(), CHUNK_COUNT);
    Ok(AdtTerrain {
        chunks,
        file_order_mismatches,
        chunks_without_mcvt,
    })
}

/// Reads one `MCNK` payload: the header and the first usable `MCVT` sub-chunk.
///
/// # Arguments
///
/// * `payload` - The `MCNK` payload, header first.
///
/// # Returns
///
/// The chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] for a header shorter than 128 bytes, an index of 16 or more, or malformed
/// sub-chunk framing before the `MCVT` is found.
fn parse_mcnk(payload: &[u8]) -> Result<TerrainChunk> {
    if payload.len() < MCNK_HEADER_LEN {
        return Err(format_error(format!(
            "root MCNK payload is {} bytes, expected at least {MCNK_HEADER_LEN}",
            payload.len()
        )));
    }
    let index_x = le_u32_at(payload, OFFSET_INDEX_X)?;
    let index_y = le_u32_at(payload, OFFSET_INDEX_Y)?;
    let is_index_valid = index_x < CHUNKS_PER_SIDE && index_y < CHUNKS_PER_SIDE;
    if !is_index_valid {
        return Err(format_error(format!(
            "MCNK index ({index_x}, {index_y}) is outside the 16 x 16 grid"
        )));
    }
    let mut holes_high = [0u8; 8];
    holes_high.copy_from_slice(bytes_at(payload, OFFSET_HOLES_HIGH, 8)?);
    let header_position = [
        le_f32_at(payload, OFFSET_POSITION)?,
        le_f32_at(payload, OFFSET_POSITION + 4)?,
        le_f32_at(payload, OFFSET_POSITION + 8)?,
    ];
    let mut mcvt = [0f32; MCVT_VERTICES];
    let mut has_mcvt = false;
    for sub in ChunkIter::new(&payload[MCNK_HEADER_LEN..]) {
        let sub = sub?;
        if &sub.id == b"MCVT" && sub.payload.len() >= MCVT_PAYLOAD_LEN {
            for (index, value) in mcvt.iter_mut().enumerate() {
                *value = le_f32_at(sub.payload, index * 4)?;
            }
            has_mcvt = true;
            break;
        }
    }
    Ok(TerrainChunk {
        index_x: u8::try_from(index_x).map_err(|_| format_error("MCNK IndexX does not fit u8"))?,
        index_y: u8::try_from(index_y).map_err(|_| format_error("MCNK IndexY does not fit u8"))?,
        flags: le_u32_at(payload, OFFSET_FLAGS)?,
        area_id: le_u32_at(payload, OFFSET_AREA_ID)?,
        header_position,
        mcvt,
        holes_high,
        holes_low: le_u16_at(payload, OFFSET_HOLES_LOW)?,
        has_mcvt,
    })
}

/// One fan triangle of a chunk: grid indices into the 145 vertices, its cell and fan index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FanTriangle {
    /// Grid indices of the three corners, counter-clockwise seen from +z in F.
    pub vertices: [u8; 3],
    /// Cell of the triangle, `row * 8 + col`, row growing south and col growing east.
    pub cell: u8,
    /// Fan index `0..4`: north, west, south, east.
    pub fan: u8,
}

/// Lists the fan triangles of one chunk.
///
/// # Arguments
///
/// * `hole_cells` - The mask from [`TerrainChunk::hole_cells`]; a set bit `row * 8 + col` removes that cell.
///
/// # Returns
///
/// The triangles in cell order then fan order, hole cells skipped, counter-clockwise seen from +z in F.
pub fn chunk_triangles(hole_cells: u64) -> impl Iterator<Item = FanTriangle> {
    (0u16..256).filter_map(move |index| {
        let cell = u8::try_from(index / 4).ok()?;
        let fan = u8::try_from(index % 4).ok()?;
        let is_hole = (hole_cells >> cell) & 1 == 1;
        if is_hole {
            return None;
        }
        let row = cell / CELLS_PER_SIDE;
        let col = cell % CELLS_PER_SIDE;
        let north_west = grid_index(row, col);
        let north_east = grid_index(row, col + 1);
        let south_west = grid_index(row + 1, col);
        let south_east = grid_index(row + 1, col + 1);
        let center = grid_index(row, col + 9);
        let vertices = match fan {
            0 => [center, north_east, north_west],
            1 => [center, north_west, south_west],
            2 => [center, south_west, south_east],
            _ => [center, south_east, north_east],
        };
        Some(FanTriangle {
            vertices,
            cell,
            fan,
        })
    })
}

/// Grid index `row * 17 + slot` as `u8`; the arguments stay within the 145-vertex grid where it is called.
///
/// # Arguments
///
/// * `row` - Grid row, `0..=8`.
/// * `slot` - Position in the row: `0..=8` for an outer vertex, `9..=16` for an inner vertex.
///
/// # Returns
///
/// `row * 17 + slot`.
fn grid_index(row: u8, slot: u8) -> u8 {
    debug_assert!(
        row <= 8 && slot <= 16,
        "grid slot ({row}, {slot}) is out of range"
    );
    row * 17 + slot
}

/// Gives the offset of one grid vertex from the chunk's north-west corner.
///
/// # Arguments
///
/// * `vertex` - Grid index in `0..145`. A larger value is a debug assertion; in release it returns `(0.0, 0.0)`.
///
/// # Returns
///
/// `(south yd, east yd)`. An outer vertex `(r, c)` is at `(r, c)` units; an inner vertex is half a unit further south
/// and east.
#[must_use]
pub fn grid_offset(vertex: usize) -> (f64, f64) {
    debug_assert!(vertex < MCVT_VERTICES, "vertex {vertex} is outside 0..145");
    checked_grid_offset(vertex).unwrap_or((0.0, 0.0))
}

/// Gives the offset of one grid vertex from the chunk's north-west corner, or `None` outside the grid.
///
/// # Arguments
///
/// * `vertex` - Grid index.
///
/// # Returns
///
/// `(south yd, east yd)` as in [`grid_offset`], or `None` when `vertex` is 145 or more.
fn checked_grid_offset(vertex: usize) -> Option<(f64, f64)> {
    if vertex >= MCVT_VERTICES {
        return None;
    }
    let row = vertex / ROW_STRIDE;
    let slot = vertex % ROW_STRIDE;
    // Row and slot are at most 8 and 16, so the conversions are exact.
    let row_units = f64::from(u8::try_from(row).unwrap_or(0));
    if slot < OUTER_PER_ROW {
        let col_units = f64::from(u8::try_from(slot).unwrap_or(0));
        Some((row_units * UNIT_YD, col_units * UNIT_YD))
    } else {
        let col_units = f64::from(u8::try_from(slot - OUTER_PER_ROW).unwrap_or(0));
        Some(((row_units + 0.5) * UNIT_YD, (col_units + 0.5) * UNIT_YD))
    }
}

/// Gives the grid index of an outer vertex.
///
/// # Arguments
///
/// * `row` - Outer row, `0..=8`, growing south.
/// * `col` - Outer column, `0..=8`, growing east.
///
/// # Returns
///
/// `row * 17 + col`.
#[must_use]
pub fn outer_vertex(row: u8, col: u8) -> usize {
    debug_assert!(
        row <= 8 && col <= 8,
        "outer vertex ({row}, {col}) is outside 0..=8"
    );
    usize::from(row) * ROW_STRIDE + usize::from(col)
}

#[cfg(test)]
mod tests {
    use super::{
        AdtTerrain, FanTriangle, MCNK_FLAG_HIGH_RES_HOLES, MCNK_FLAG_IMPASS, MCVT_VERTICES,
        TerrainChunk, checked_grid_offset, chunk_triangles, grid_offset, outer_vertex,
        parse_adt_terrain,
    };
    use crate::WowReadError;
    use crate::test_fixtures::{LeWriter, assert_never_panics, chunk};
    use crate::world_frame::{AdtCoord, CHUNK_YD, HALF_MAP_YD, TILE_YD, UNIT_YD};

    /// Fields of one synthetic `MCNK`.
    #[derive(Debug, Clone)]
    struct ChunkSpec {
        index_x: u32,
        index_y: u32,
        flags: u32,
        area_id: u32,
        position: [f32; 3],
        holes_high: [u8; 8],
        holes_low: u16,
        /// `MCVT` payload length in bytes; `None` writes no `MCVT` sub-chunk.
        mcvt_len: Option<usize>,
        /// `MCVT` value of each vertex.
        mcvt: Vec<f32>,
    }

    impl ChunkSpec {
        /// A flat chunk at the given index with every `MCVT` value zero.
        fn flat(index_x: u32, index_y: u32) -> Self {
            Self {
                index_x,
                index_y,
                flags: 0,
                area_id: 0,
                position: [0.0; 3],
                holes_high: [0; 8],
                holes_low: 0,
                mcvt_len: Some(580),
                mcvt: vec![0.0; MCVT_VERTICES],
            }
        }
    }

    /// Builds one `MCNK` chunk (framing included).
    fn mcnk(spec: &ChunkSpec) -> Vec<u8> {
        let mut header = vec![0u8; 0x80];
        header[0..4].copy_from_slice(&spec.flags.to_le_bytes());
        header[4..8].copy_from_slice(&spec.index_x.to_le_bytes());
        header[8..12].copy_from_slice(&spec.index_y.to_le_bytes());
        header[0x14..0x1C].copy_from_slice(&spec.holes_high);
        header[0x34..0x38].copy_from_slice(&spec.area_id.to_le_bytes());
        header[0x3C..0x3E].copy_from_slice(&spec.holes_low.to_le_bytes());
        let position = LeWriter::new().vec3(spec.position).finish();
        header[0x68..0x74].copy_from_slice(&position);
        // A leading unrelated sub-chunk proves the walk does not rely on a header offset.
        let mut payload = header;
        payload.extend(chunk("MCNR", &[0u8; 8]));
        if let Some(len) = spec.mcvt_len {
            let mut values = LeWriter::new();
            for value in &spec.mcvt {
                values = values.f32(*value);
            }
            let mut bytes = values.finish();
            bytes.resize(len, 0);
            payload.extend(chunk("MCVT", &bytes));
        }
        chunk("MCNK", &payload)
    }

    /// Builds a root ADT from chunk specs, in the given file order.
    fn root_adt(specs: &[ChunkSpec]) -> Vec<u8> {
        let mut out = chunk("MVER", &18u32.to_le_bytes());
        for spec in specs {
            out.extend(mcnk(spec));
        }
        out
    }

    /// All 256 flat chunks in index order.
    fn all_chunks() -> Vec<ChunkSpec> {
        (0..256u32)
            .map(|slot| ChunkSpec::flat(slot % 16, slot / 16))
            .collect()
    }

    /// Parses an ADT of 256 chunks where `edit` changes the chunk at index `(x, y)`.
    fn parse_with(x: u32, y: u32, edit: impl Fn(&mut ChunkSpec)) -> TerrainChunk {
        let mut specs = all_chunks();
        edit(&mut specs[(y * 16 + x) as usize]);
        let terrain = parse_adt_terrain(&root_adt(&specs)).unwrap();
        terrain.chunks[(y * 16 + x) as usize].clone()
    }

    fn is_format_error<T>(result: &Result<T, WowReadError>) -> bool {
        matches!(result, Err(WowReadError::Format(_)))
    }

    /// F position `(x, y, z)` of a vertex of a chunk of tile `(30, 21)`.
    fn vertex_in_f(chunk: &TerrainChunk, vertex: usize) -> [f64; 3] {
        let (corner_x, corner_y) = AdtCoord::new(30, 21).unwrap().corner();
        let (south, east) = grid_offset(vertex);
        let chunk_south = f64::from(chunk.index_y) * CHUNK_YD;
        let chunk_east = f64::from(chunk.index_x) * CHUNK_YD;
        [
            corner_x - chunk_south - south,
            corner_y - chunk_east - east,
            f64::from(chunk.height(vertex)),
        ]
    }

    fn normal(chunk: &TerrainChunk, triangle: FanTriangle) -> [f64; 3] {
        let corners = triangle
            .vertices
            .map(|vertex| vertex_in_f(chunk, usize::from(vertex)));
        let first = corners[0];
        let to_second = [
            corners[1][0] - first[0],
            corners[1][1] - first[1],
            corners[1][2] - first[2],
        ];
        let to_third = [
            corners[2][0] - first[0],
            corners[2][1] - first[1],
            corners[2][2] - first[2],
        ];
        [
            to_second[1] * to_third[2] - to_second[2] * to_third[1],
            to_second[2] * to_third[0] - to_second[0] * to_third[2],
            to_second[0] * to_third[1] - to_second[1] * to_third[0],
        ]
    }

    #[test]
    fn public_types_derive_debug_clone_and_partial_eq() {
        fn needs<T: std::fmt::Debug + Clone + PartialEq>() {}
        needs::<TerrainChunk>();
        needs::<AdtTerrain>();
        needs::<FanTriangle>();
    }

    #[test]
    fn g3_reversed_file_order_is_placed_by_index() {
        let mut specs = all_chunks();
        for (position, spec) in specs.iter_mut().enumerate() {
            spec.area_id = u32::try_from(position).unwrap();
        }
        specs.reverse();
        let terrain = parse_adt_terrain(&root_adt(&specs)).unwrap();
        assert_eq!(terrain.file_order_mismatches, 256);
        for (slot, chunk) in terrain.chunks.iter().enumerate() {
            let placed = usize::from(chunk.index_y) * 16 + usize::from(chunk.index_x);
            assert_eq!(placed, slot);
            assert_eq!(chunk.area_id as usize, slot);
        }
    }

    #[test]
    fn index_order_file_has_no_mismatches() {
        let terrain = parse_adt_terrain(&root_adt(&all_chunks())).unwrap();
        assert_eq!(terrain.file_order_mismatches, 0);
        assert_eq!(terrain.chunks_without_mcvt, 0);
        assert_eq!(terrain.chunks.len(), 256);
    }

    #[test]
    fn g3_duplicated_index_is_a_format_error() {
        let mut specs = all_chunks();
        specs[5] = ChunkSpec::flat(0, 0);
        assert!(is_format_error(&parse_adt_terrain(&root_adt(&specs))));
    }

    #[test]
    fn g3_255_chunks_is_a_format_error() {
        let mut specs = all_chunks();
        specs.pop();
        assert!(is_format_error(&parse_adt_terrain(&root_adt(&specs))));
    }

    #[test]
    fn more_than_256_chunks_is_a_format_error() {
        let mut specs = all_chunks();
        specs.push(ChunkSpec::flat(0, 0));
        assert!(is_format_error(&parse_adt_terrain(&root_adt(&specs))));
    }

    #[test]
    fn g3_index_16_is_a_format_error_and_15_is_accepted() {
        let mut specs = all_chunks();
        specs[255] = ChunkSpec::flat(16, 15);
        assert!(is_format_error(&parse_adt_terrain(&root_adt(&specs))));
        specs[255] = ChunkSpec::flat(15, 16);
        assert!(is_format_error(&parse_adt_terrain(&root_adt(&specs))));
        specs[255] = ChunkSpec::flat(15, 15);
        assert!(parse_adt_terrain(&root_adt(&specs)).is_ok());
    }

    #[test]
    fn a_header_below_128_bytes_is_a_format_error() {
        let mut data = root_adt(&all_chunks()[..255]);
        data.extend(chunk("MCNK", &[0u8; 127]));
        assert!(is_format_error(&parse_adt_terrain(&data)));
    }

    #[test]
    fn framing_errors_are_format_errors() {
        let mut data = root_adt(&all_chunks());
        assert!(parse_adt_terrain(&data).is_ok());
        assert!(is_format_error(&parse_adt_terrain(&data[..data.len() - 3])));
        data.extend_from_slice(&[0u8; 3]);
        assert!(is_format_error(&parse_adt_terrain(&data)));
        assert!(is_format_error(&parse_adt_terrain(&[])));
    }

    /// Builds a root ADT whose last chunk, index (15, 15), carries `sub_chunks` raw after its header.
    fn root_adt_with_last_sub_chunks(sub_chunks: &[u8]) -> Vec<u8> {
        let mut data = root_adt(&all_chunks()[..255]);
        let mut header = vec![0u8; 0x80];
        header[4..8].copy_from_slice(&15u32.to_le_bytes());
        header[8..12].copy_from_slice(&15u32.to_le_bytes());
        let mut payload = header;
        payload.extend_from_slice(sub_chunks);
        data.extend(chunk("MCNK", &payload));
        data
    }

    /// A sub-chunk whose declared size runs past the end of the payload.
    fn overrunning_sub_chunk() -> Vec<u8> {
        let mut bytes = b"MCNR".to_vec();
        bytes.extend_from_slice(&1000u32.to_le_bytes());
        bytes.extend_from_slice(&[0u8; 4]);
        bytes
    }

    #[test]
    fn sub_chunk_framing_overrun_before_mcvt_is_a_format_error() {
        let data = root_adt_with_last_sub_chunks(&overrunning_sub_chunk());
        assert!(is_format_error(&parse_adt_terrain(&data)));
    }

    #[test]
    fn sub_chunk_framing_overrun_after_a_complete_mcvt_is_ignored() {
        let mut subs = chunk("MCVT", &[0u8; 580]);
        subs.extend(overrunning_sub_chunk());
        let terrain = parse_adt_terrain(&root_adt_with_last_sub_chunks(&subs)).unwrap();
        assert!(terrain.chunks[255].has_mcvt);
    }

    #[test]
    fn outer_vertex_outside_the_grid_is_a_debug_assertion() {
        if cfg!(debug_assertions) {
            assert!(std::panic::catch_unwind(|| outer_vertex(9, 0)).is_err());
            assert!(std::panic::catch_unwind(|| outer_vertex(0, 9)).is_err());
        }
        assert_eq!(outer_vertex(8, 8), 144);
    }

    #[test]
    fn checked_helpers_reject_vertex_145_in_every_build() {
        let chunk = parse_with(0, 0, |spec| spec.position = [0.0, 0.0, 7.0]);
        assert_eq!(checked_grid_offset(145), None);
        assert_eq!(
            checked_grid_offset(144),
            Some((8.0 * UNIT_YD, 8.0 * UNIT_YD))
        );
        assert_eq!(chunk.checked_height(145), None);
        assert_eq!(chunk.checked_height(144), Some(7.0));
    }

    #[test]
    fn g4_mcvt_values_equal_to_their_index_read_through_the_grid_formulas() {
        let chunk = parse_with(1, 1, |spec| {
            spec.position = [0.0, 0.0, 100.0];
            spec.mcvt = (0..u16::try_from(MCVT_VERTICES).unwrap())
                .map(f32::from)
                .collect();
        });
        assert_eq!(outer_vertex(3, 5), 56);
        assert!((chunk.mcvt[outer_vertex(3, 5)] - 56.0).abs() < f32::EPSILON);
        let inner_3_5 = 3 * 17 + 9 + 5;
        assert!((chunk.mcvt[inner_3_5] - 65.0).abs() < f32::EPSILON);
        assert!((chunk.height(outer_vertex(3, 5)) - 156.0).abs() < f32::EPSILON);
        assert!((chunk.height(inner_3_5) - 165.0).abs() < f32::EPSILON);
        assert_eq!(outer_vertex(8, 8), 144);
    }

    #[test]
    fn height_of_a_vertex_outside_the_grid_is_a_debug_assertion() {
        let chunk = parse_with(0, 0, |spec| spec.position = [0.0, 0.0, 7.0]);
        if cfg!(debug_assertions) {
            let outcome = std::panic::catch_unwind(|| chunk.height(145));
            assert!(outcome.is_err());
        } else {
            assert!((chunk.height(145) - 7.0).abs() < f32::EPSILON);
        }
    }

    #[test]
    fn grid_offset_of_a_vertex_outside_the_grid_is_a_debug_assertion() {
        if cfg!(debug_assertions) {
            assert!(std::panic::catch_unwind(|| grid_offset(145)).is_err());
        } else {
            assert_eq!(grid_offset(145), (0.0, 0.0));
        }
    }

    #[test]
    fn g5_flat_chunk_yields_256_upward_triangles_in_cell_then_fan_order() {
        let chunk = parse_with(0, 0, |_| {});
        let triangles: Vec<FanTriangle> = chunk_triangles(0).collect();
        assert_eq!(triangles.len(), 256);
        for (position, triangle) in triangles.iter().enumerate() {
            assert_eq!(usize::from(triangle.cell), position / 4);
            assert_eq!(usize::from(triangle.fan), position % 4);
            let normal_z = normal(&chunk, *triangle)[2];
            assert!((normal_z - UNIT_YD * UNIT_YD / 2.0).abs() < 1e-6);
        }
    }

    #[test]
    fn g5_fan_triangles_use_the_documented_corners() {
        // Cell (row 1, col 2): NW outer (1, 2) = 19, NE = 20, SW = 36, SE = 37, C inner (1, 2) = 28.
        let cell = 8 + 2;
        let fans: Vec<[u8; 3]> = chunk_triangles(0)
            .filter(|triangle| usize::from(triangle.cell) == cell)
            .map(|triangle| triangle.vertices)
            .collect();
        assert_eq!(
            fans,
            vec![[28, 20, 19], [28, 19, 36], [28, 36, 37], [28, 37, 20]]
        );
    }

    #[test]
    fn g5_raised_inner_vertex_gives_four_faces_sloping_away_from_it() {
        let center = 3 * 17 + 9 + 4;
        let chunk = parse_with(0, 0, |spec| spec.mcvt[3 * 17 + 9 + 4] = 1.0);
        let cell = 3 * 8 + 4;
        let faces: Vec<FanTriangle> = chunk_triangles(0)
            .filter(|triangle| usize::from(triangle.cell) == cell)
            .collect();
        assert_eq!(faces.len(), 4);
        for face in &faces {
            assert_eq!(usize::from(face.vertices[0]), center);
            let n = normal(&chunk, *face);
            assert!(n[2] > 0.0);
            match face.fan {
                // North side: the slope faces north (+x in F).
                0 => assert!(n[0] > 0.0 && n[1].abs() < 1e-6),
                // West side: +y in F.
                1 => assert!(n[1] > 0.0 && n[0].abs() < 1e-6),
                // South side: -x.
                2 => assert!(n[0] < 0.0 && n[1].abs() < 1e-6),
                // East side: -y.
                _ => assert!(n[1] < 0.0 && n[0].abs() < 1e-6),
            }
        }
    }

    #[test]
    fn g6_chunk_3_5_of_tile_30_21_places_vertex_zero_in_f() {
        let chunk = parse_with(3, 5, |spec| spec.position = [12.5, -3.25, 40.0]);
        let origin = vertex_in_f(&chunk, 0);
        let expected_x = HALF_MAP_YD - 21.0 * TILE_YD - 5.0 * CHUNK_YD;
        let expected_y = HALF_MAP_YD - 30.0 * TILE_YD - 3.0 * CHUNK_YD;
        assert!((origin[0] - expected_x).abs() < 1e-9);
        assert!((origin[1] - expected_y).abs() < 1e-9);
        let inner = vertex_in_f(&chunk, 9);
        assert!((origin[0] - inner[0] - UNIT_YD / 2.0).abs() < 1e-9);
        assert!((origin[1] - inner[1] - UNIT_YD / 2.0).abs() < 1e-9);
        let [north, west, base_z] = chunk.header_position;
        assert!((north - 12.5).abs() < f32::EPSILON);
        assert!((west + 3.25).abs() < f32::EPSILON);
        assert!((base_z - 40.0).abs() < f32::EPSILON);
    }

    #[test]
    fn grid_offset_orders_outer_and_inner_vertices() {
        assert_eq!(grid_offset(0), (0.0, 0.0));
        assert_eq!(grid_offset(8), (0.0, 8.0 * UNIT_YD));
        assert_eq!(grid_offset(17), (UNIT_YD, 0.0));
        assert_eq!(grid_offset(144), (8.0 * UNIT_YD, 8.0 * UNIT_YD));
        assert_eq!(grid_offset(9 + 7), (0.5 * UNIT_YD, 7.5 * UNIT_YD));
    }

    #[test]
    fn g7_high_resolution_hole_bit_removes_one_cell() {
        let chunk = parse_with(0, 0, |spec| {
            spec.flags = MCNK_FLAG_HIGH_RES_HOLES;
            spec.holes_high[2] = 0b0000_1000;
            // The low-resolution field must be ignored under flag 0x10000.
            spec.holes_low = 0xFFFF;
        });
        let mask = chunk.hole_cells();
        assert_eq!(mask, 1u64 << 19);
        let triangles: Vec<FanTriangle> = chunk_triangles(mask).collect();
        assert_eq!(triangles.len(), 252);
        assert!(triangles.iter().all(|triangle| triangle.cell != 19));
    }

    #[test]
    fn g8_low_resolution_bit_5_removes_a_two_by_two_block() {
        let chunk = parse_with(0, 0, |spec| {
            spec.holes_low = 1 << 5;
            // The high-resolution bytes must be ignored when the flag is clear.
            spec.holes_high = [0xFF; 8];
        });
        let mask = chunk.hole_cells();
        let expected: u64 = [18u32, 19, 26, 27].iter().map(|bit| 1u64 << bit).sum();
        assert_eq!(mask, expected);
        assert_eq!(chunk_triangles(mask).count(), 240);
        // Bit 6 is block row 1, block column 2: an asymmetric block that a row/column swap would move.
        let asymmetric = parse_with(0, 0, |spec| spec.holes_low = 1 << 6);
        let expected_asymmetric: u64 = [20u32, 21, 28, 29].iter().map(|bit| 1u64 << bit).sum();
        assert_eq!(asymmetric.hole_cells(), expected_asymmetric);
    }

    #[test]
    fn full_and_empty_hole_masks_remove_everything_or_nothing() {
        assert_eq!(chunk_triangles(u64::MAX).count(), 0);
        assert_eq!(chunk_triangles(0).count(), 256);
        let all_low = parse_with(0, 0, |spec| spec.holes_low = 0xFFFF);
        assert_eq!(all_low.hole_cells(), u64::MAX);
        let none = parse_with(0, 0, |_| {});
        assert_eq!(none.hole_cells(), 0);
    }

    #[test]
    fn g9_only_flag_0x2_is_impassable_and_geometry_is_kept() {
        let tagged = parse_with(2, 2, |spec| spec.flags = MCNK_FLAG_IMPASS);
        let clear = parse_with(2, 2, |spec| spec.flags = 0);
        let high_res = parse_with(2, 2, |spec| spec.flags = MCNK_FLAG_HIGH_RES_HOLES);
        let with_other_bit = parse_with(2, 2, |spec| spec.flags = MCNK_FLAG_IMPASS | 0x40);
        let with_high_res = parse_with(2, 2, |spec| {
            spec.flags = MCNK_FLAG_IMPASS | MCNK_FLAG_HIGH_RES_HOLES;
        });
        assert!(tagged.is_impassable());
        assert!(with_other_bit.is_impassable());
        assert!(with_high_res.is_impassable());
        assert!(!clear.is_impassable());
        assert!(!high_res.is_impassable());
        assert_eq!(tagged.flags, 0x2);
        assert_eq!(chunk_triangles(tagged.hole_cells()).count(), 256);
        assert!(tagged.has_mcvt);
        let kept = parse_with(2, 2, |spec| {
            spec.flags = MCNK_FLAG_IMPASS;
            spec.position = [1.5, 2.5, 30.0];
            spec.mcvt = (0..u16::try_from(MCVT_VERTICES).unwrap())
                .map(f32::from)
                .collect();
        });
        for (actual, expected) in kept.header_position.iter().zip([1.5f32, 2.5, 30.0]) {
            assert!((actual - expected).abs() < f32::EPSILON);
        }
        for vertex in 0..MCVT_VERTICES {
            let expected = 30.0 + f32::from(u16::try_from(vertex).unwrap());
            assert!((kept.height(vertex) - expected).abs() < f32::EPSILON);
        }
    }

    #[test]
    fn g39_area_ids_are_indexed_by_chunk_regardless_of_file_order() {
        let mut specs = all_chunks();
        for spec in &mut specs {
            spec.area_id = 1000 + spec.index_y * 16 + spec.index_x;
        }
        specs.reverse();
        let ids = parse_adt_terrain(&root_adt(&specs)).unwrap().area_ids();
        for (slot, id) in ids.iter().enumerate() {
            assert_eq!(*id as usize, 1000 + slot);
        }
    }

    #[test]
    fn mcvt_below_580_bytes_or_missing_is_flat_at_base_z_and_counted() {
        let mut specs = all_chunks();
        specs[0].mcvt_len = Some(579);
        specs[0].position = [0.0, 0.0, 9.0];
        specs[0].mcvt = vec![5.0; MCVT_VERTICES];
        specs[1].mcvt_len = None;
        specs[1].position = [0.0, 0.0, 4.0];
        specs[2].mcvt = vec![5.0; MCVT_VERTICES];
        specs[2].position = [0.0, 0.0, 1.0];
        let terrain = parse_adt_terrain(&root_adt(&specs)).unwrap();
        assert_eq!(terrain.chunks_without_mcvt, 2);
        for (slot, base_z) in [(0usize, 9.0f32), (1, 4.0)] {
            let chunk = &terrain.chunks[slot];
            assert!(!chunk.has_mcvt);
            assert!(chunk.mcvt.iter().all(|value| *value == 0.0));
            assert!((chunk.height(70) - base_z).abs() < f32::EPSILON);
        }
        assert!(terrain.chunks[2].has_mcvt);
        assert!((terrain.chunks[2].height(70) - 6.0).abs() < f32::EPSILON);
    }

    #[test]
    fn p1_terrain_parser_never_panics_on_10000_mutations() {
        let valid = root_adt(&all_chunks());
        assert_never_panics("parse_adt_terrain", 0x00AD_7001, 10_000, &valid, |bytes| {
            parse_adt_terrain(bytes)
        });
    }
}
