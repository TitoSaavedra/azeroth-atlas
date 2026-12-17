//! `WARG` v1 area grids: the `MCNK` area id of every terrain chunk inside a box of ADT tiles of one map.
//!
//! A grid is little-endian with a 28-byte header and one `u32` per chunk, row-major from the north-west chunk of the
//! box. The format table lives in `docs/route-data.md`. [`AreaGrid::decode`] is the only reader and rejects anything
//! the writer cannot produce.

/// Cell value where no ADT exists or it could not be read.
pub const NO_ADT: u32 = u32::MAX;

/// Edge of one ADT tile in yards (part 00 Table 2.1).
pub const TILE_YD: f64 = 1600.0 / 3.0;

/// Edge of one terrain chunk in yards: one sixteenth of a tile.
pub const CHUNK_YD: f64 = TILE_YD / 16.0;

/// Distance in yards from the map centre to its north or west edge: 32 tiles.
pub const HALF_MAP_YD: f64 = 32.0 * TILE_YD;

/// Magic of a `WARG` file.
const MAGIC: [u8; 4] = *b"WARG";

/// Version written and accepted.
const VERSION: u32 = 1;

/// Size of the header in bytes.
const HEADER_BYTES: usize = 28;

/// Chunks along one edge of a tile.
const CHUNKS_PER_TILE: u32 = 16;

/// Tiles along one edge of a map.
const TILES_PER_MAP: u32 = 64;

/// One cell of a grid, found by position or by traversal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CellRef {
    /// Column of the cell inside the box, counted from its west edge (grows as `y` falls).
    pub col: u32,
    /// Row of the cell inside the box, counted from its north edge (grows as `x` falls).
    pub row: u32,
    /// The stored value: an `MCNK` area id, or [`NO_ADT`].
    pub value: u32,
}

/// Errors of the area grid.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum GridError {
    /// The first four bytes are not `WARG`.
    #[error("bad magic {found:?}")]
    BadMagic {
        /// The four bytes found.
        found: [u8; 4],
    },
    /// The version is not 1.
    #[error("unsupported WARG version {found}")]
    UnsupportedVersion {
        /// The version found.
        found: u32,
    },
    /// The box leaves the 64 x 64 tile map or is empty.
    #[error("box ({min_x}, {min_y}) {cols} x {rows} leaves the 64 x 64 map")]
    Box {
        /// West ADT column of the box.
        min_x: u32,
        /// North ADT row of the box.
        min_y: u32,
        /// Width of the box in ADTs.
        cols: u32,
        /// Height of the box in ADTs.
        rows: u32,
    },
    /// The file is shorter than the header, its size does not match the box, or the header is inconsistent.
    #[error("size {found} bytes, expected {expected}")]
    Size {
        /// The size (or header value) found.
        found: u64,
        /// The size (or header value) expected.
        expected: u64,
    },
    /// The ADT is not inside the box of the grid.
    #[error("ADT ({ax}, {ay}) is outside the grid box")]
    OutsideBox {
        /// ADT column.
        ax: u8,
        /// ADT row.
        ay: u8,
    },
}

/// The area ids of every chunk of a box of ADTs on one map.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AreaGrid {
    map_id: u32,
    adt_min_x: u8,
    adt_min_y: u8,
    adt_cols: u8,
    adt_rows: u8,
    cells: Vec<u32>,
}

/// Converts a `u32` to an index; a value that does not fit gives `usize::MAX`, which no slice holds.
fn to_index(value: u32) -> usize {
    usize::try_from(value).unwrap_or(usize::MAX)
}

/// Checks that a box lies inside the 64 x 64 map and has at least one ADT.
fn check_box(min_x: u32, min_y: u32, cols: u32, rows: u32) -> Result<(), GridError> {
    let has_origin = min_x < TILES_PER_MAP && min_y < TILES_PER_MAP;
    let has_size = (1..=TILES_PER_MAP).contains(&cols) && (1..=TILES_PER_MAP).contains(&rows);
    let is_inside = min_x + cols <= TILES_PER_MAP && min_y + rows <= TILES_PER_MAP;
    if has_origin && has_size && is_inside {
        return Ok(());
    }
    Err(GridError::Box {
        min_x,
        min_y,
        cols,
        rows,
    })
}

/// Returns the number of cells of a box in ADTs.
fn cells_of_box(cols: u32, rows: u32) -> u64 {
    u64::from(cols * CHUNKS_PER_TILE) * u64::from(rows * CHUNKS_PER_TILE)
}

/// Returns the size in bytes of a file with `cell_count` cells.
fn file_size(cell_count: u64) -> u64 {
    HEADER_BYTES as u64 + 4 * cell_count
}

/// Reads a little-endian `u32` at `offset`; the caller guarantees the header is complete.
fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    let mut word = [0_u8; 4];
    word.copy_from_slice(&bytes[offset..offset + 4]);
    u32::from_le_bytes(word)
}

/// Reads a little-endian `u16` at `offset`; the caller guarantees the header is complete.
fn read_u16(bytes: &[u8], offset: usize) -> u16 {
    let mut word = [0_u8; 2];
    word.copy_from_slice(&bytes[offset..offset + 2]);
    u16::from_le_bytes(word)
}

/// Returns the sign of a delta as a step: `1`, `-1` or `0`.
fn step_of(delta: f64) -> i64 {
    if delta > 0.0 {
        1
    } else if delta < 0.0 {
        -1
    } else {
        0
    }
}

/// Returns the cell coordinate of a position in cell space. The caller keeps the value inside the box, so it
/// is small and the cast is exact.
#[allow(
    clippy::cast_possible_truncation,
    reason = "the value is clamped to the box, at most 1024"
)]
fn floor_cell(value: f64) -> i64 {
    value.floor() as i64
}

/// Returns the parameter at which a segment leaves cell `cell` along one axis, `INFINITY` when it does not move.
fn first_crossing(start: f64, delta: f64, cell: i64) -> f64 {
    #[allow(clippy::cast_precision_loss, reason = "the cell index is at most 1024")]
    let cell_edge = cell as f64;
    if delta > 0.0 {
        (cell_edge + 1.0 - start) / delta
    } else if delta < 0.0 {
        (start - cell_edge) / -delta
    } else {
        f64::INFINITY
    }
}

/// Clips a segment in cell space to the rectangle `[0, width] x [0, height]` (Liang-Barsky). Returns the clipped
/// end points, or `None` when the segment misses the rectangle.
fn clip_segment(
    start: [f64; 2],
    end: [f64; 2],
    width: f64,
    height: f64,
) -> Option<([f64; 2], [f64; 2])> {
    let delta = [end[0] - start[0], end[1] - start[1]];
    let limits = [
        (-delta[0], start[0]),
        (delta[0], width - start[0]),
        (-delta[1], start[1]),
        (delta[1], height - start[1]),
    ];
    let mut t_enter = 0.0_f64;
    let mut t_leave = 1.0_f64;
    for (direction, room) in limits {
        if direction == 0.0 {
            if room < 0.0 {
                return None;
            }
            continue;
        }
        let ratio = room / direction;
        if direction < 0.0 {
            if ratio > t_leave {
                return None;
            }
            t_enter = t_enter.max(ratio);
        } else {
            if ratio < t_enter {
                return None;
            }
            t_leave = t_leave.min(ratio);
        }
    }
    let point_at = |t: f64| {
        [
            (start[0] + t * delta[0]).clamp(0.0, width),
            (start[1] + t * delta[1]).clamp(0.0, height),
        ]
    };
    Some((point_at(t_enter), point_at(t_leave)))
}

impl AreaGrid {
    /// Creates a grid with every cell [`NO_ADT`].
    ///
    /// # Errors
    /// [`GridError::Box`] when the box leaves the 64 x 64 tile map or has no ADT.
    pub fn new(
        map_id: u32,
        adt_min_x: u8,
        adt_min_y: u8,
        adt_cols: u8,
        adt_rows: u8,
    ) -> Result<Self, GridError> {
        check_box(
            u32::from(adt_min_x),
            u32::from(adt_min_y),
            u32::from(adt_cols),
            u32::from(adt_rows),
        )?;
        let count = cells_of_box(u32::from(adt_cols), u32::from(adt_rows));
        let cells = vec![NO_ADT; usize::try_from(count).unwrap_or(0)];
        Ok(Self {
            map_id,
            adt_min_x,
            adt_min_y,
            adt_cols,
            adt_rows,
            cells,
        })
    }

    /// Writes the 256 area ids of one ADT; chunk `(index_x, index_y)` is `area_ids[index_y * 16 + index_x]`.
    ///
    /// # Errors
    /// [`GridError::OutsideBox`] when the ADT `(ax, ay)` is not inside the box.
    pub fn set_adt(&mut self, ax: u8, ay: u8, area_ids: &[u32; 256]) -> Result<(), GridError> {
        let is_inside_cols =
            ax >= self.adt_min_x && u32::from(ax - self.adt_min_x) < u32::from(self.adt_cols);
        let is_inside_rows =
            ay >= self.adt_min_y && u32::from(ay - self.adt_min_y) < u32::from(self.adt_rows);
        if !is_inside_cols || !is_inside_rows {
            return Err(GridError::OutsideBox { ax, ay });
        }
        let first_col = u32::from(ax - self.adt_min_x) * CHUNKS_PER_TILE;
        let first_row = u32::from(ay - self.adt_min_y) * CHUNKS_PER_TILE;
        let width = self.cols();
        for index_y in 0..CHUNKS_PER_TILE {
            for index_x in 0..CHUNKS_PER_TILE {
                let cell = to_index((first_row + index_y) * width + first_col + index_x);
                let source = to_index(index_y * CHUNKS_PER_TILE + index_x);
                self.cells[cell] = area_ids[source];
            }
        }
        Ok(())
    }

    /// Returns the `WARG` v1 bytes: the 28-byte header and every cell, little-endian.
    #[must_use]
    pub fn encode(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(HEADER_BYTES + 4 * self.cells.len());
        bytes.extend_from_slice(&MAGIC);
        bytes.extend_from_slice(&VERSION.to_le_bytes());
        bytes.extend_from_slice(&self.map_id.to_le_bytes());
        bytes.extend_from_slice(&u16::from(self.adt_min_x).to_le_bytes());
        bytes.extend_from_slice(&u16::from(self.adt_min_y).to_le_bytes());
        bytes.extend_from_slice(&u16::from(self.adt_cols).to_le_bytes());
        bytes.extend_from_slice(&u16::from(self.adt_rows).to_le_bytes());
        bytes.extend_from_slice(&self.cell_count().to_le_bytes());
        bytes.extend_from_slice(&0_u32.to_le_bytes());
        for cell in &self.cells {
            bytes.extend_from_slice(&cell.to_le_bytes());
        }
        bytes
    }

    /// Reads a `WARG` v1 file. A header `cell_count` that does not match the box and a non-zero reserved word are
    /// reported as [`GridError::Size`] (the first with the sizes the two counts give, the second with the word found
    /// and `0`).
    ///
    /// # Errors
    /// [`GridError::Size`] for a file shorter than the header or of the wrong size, [`GridError::BadMagic`],
    /// [`GridError::UnsupportedVersion`], [`GridError::Box`].
    pub fn decode(bytes: &[u8]) -> Result<Self, GridError> {
        if bytes.len() < HEADER_BYTES {
            return Err(GridError::Size {
                found: bytes.len() as u64,
                expected: HEADER_BYTES as u64,
            });
        }
        let found_magic = [bytes[0], bytes[1], bytes[2], bytes[3]];
        if found_magic != MAGIC {
            return Err(GridError::BadMagic { found: found_magic });
        }
        let version = read_u32(bytes, 4);
        if version != VERSION {
            return Err(GridError::UnsupportedVersion { found: version });
        }
        let map_id = read_u32(bytes, 8);
        let min_x = u32::from(read_u16(bytes, 12));
        let min_y = u32::from(read_u16(bytes, 14));
        let cols = u32::from(read_u16(bytes, 16));
        let rows = u32::from(read_u16(bytes, 18));
        check_box(min_x, min_y, cols, rows)?;
        let box_cells = cells_of_box(cols, rows);
        let header_cells = u64::from(read_u32(bytes, 20));
        if header_cells != box_cells {
            return Err(GridError::Size {
                found: file_size(header_cells),
                expected: file_size(box_cells),
            });
        }
        let reserved = read_u32(bytes, 24);
        if reserved != 0 {
            return Err(GridError::Size {
                found: u64::from(reserved),
                expected: 0,
            });
        }
        let expected_size = file_size(box_cells);
        if bytes.len() as u64 != expected_size {
            return Err(GridError::Size {
                found: bytes.len() as u64,
                expected: expected_size,
            });
        }
        let cells = bytes[HEADER_BYTES..]
            .chunks_exact(4)
            .map(|word| u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
            .collect();
        // The checks above bound every box value by 64, so the narrowing is exact.
        let narrow = |value: u32| u8::try_from(value).unwrap_or(u8::MAX);
        Ok(Self {
            map_id,
            adt_min_x: narrow(min_x),
            adt_min_y: narrow(min_y),
            adt_cols: narrow(cols),
            adt_rows: narrow(rows),
            cells,
        })
    }

    /// Returns the map id of the grid.
    #[must_use]
    pub fn map_id(&self) -> u32 {
        self.map_id
    }

    /// Returns the number of cells: `adt_cols * 16 * adt_rows * 16`.
    #[must_use]
    pub fn cell_count(&self) -> u32 {
        self.cols() * self.rows()
    }

    /// Returns the west ADT column of the box.
    #[must_use]
    pub fn adt_min_x(&self) -> u8 {
        self.adt_min_x
    }

    /// Returns the north ADT row of the box.
    #[must_use]
    pub fn adt_min_y(&self) -> u8 {
        self.adt_min_y
    }

    /// Returns the width of the box in cells (chunks).
    #[must_use]
    pub fn cols(&self) -> u32 {
        u32::from(self.adt_cols) * CHUNKS_PER_TILE
    }

    /// Returns the height of the box in cells (chunks).
    #[must_use]
    pub fn rows(&self) -> u32 {
        u32::from(self.adt_rows) * CHUNKS_PER_TILE
    }

    /// Returns the value of the cell at `(col, row)` inside the box, `None` outside it.
    #[must_use]
    pub fn cell(&self, col: u32, row: u32) -> Option<u32> {
        if col >= self.cols() || row >= self.rows() {
            return None;
        }
        let index = to_index(row) * to_index(self.cols()) + to_index(col);
        self.cells.get(index).copied()
    }

    /// Returns the world rectangle `[x_min, y_min, x_max, y_max]` of the cell at `(col, row)`. Rows follow `x` and
    /// columns follow `y`, both falling as the index grows; a cell outside the box still has a rectangle.
    #[must_use]
    pub fn cell_box(&self, col: u32, row: u32) -> [f64; 4] {
        let global_col = f64::from(col) + f64::from(self.adt_min_x) * f64::from(CHUNKS_PER_TILE);
        let global_row = f64::from(row) + f64::from(self.adt_min_y) * f64::from(CHUNKS_PER_TILE);
        let x_max = HALF_MAP_YD - global_row * CHUNK_YD;
        let y_max = HALF_MAP_YD - global_col * CHUNK_YD;
        [x_max - CHUNK_YD, y_max - CHUNK_YD, x_max, y_max]
    }

    /// Returns the cell holding the world position `(x, y)`: global chunk column `floor((HALF_MAP_YD - y) /
    /// CHUNK_YD)` and row `floor((HALF_MAP_YD - x) / CHUNK_YD)`, minus the box origin. `None` outside the box and
    /// for a position that is not finite.
    #[must_use]
    pub fn cell_at(&self, x: f64, y: f64) -> Option<CellRef> {
        let origin_col = f64::from(self.adt_min_x) * f64::from(CHUNKS_PER_TILE);
        let origin_row = f64::from(self.adt_min_y) * f64::from(CHUNKS_PER_TILE);
        let col = ((HALF_MAP_YD - y) / CHUNK_YD).floor() - origin_col;
        let row = ((HALF_MAP_YD - x) / CHUNK_YD).floor() - origin_row;
        let is_inside = col >= 0.0
            && col < f64::from(self.cols())
            && row >= 0.0
            && row < f64::from(self.rows());
        if !is_inside {
            return None;
        }
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "both values are whole numbers inside the box, checked above"
        )]
        let (col, row) = (col as u32, row as u32);
        let value = self.cell(col, row)?;
        Some(CellRef { col, row, value })
    }

    /// Returns every cell the segment from `a` to `b` (each `[x, y]`) crosses, each once, in order of traversal.
    /// A cell owns its west and north edges (half-open), so a segment along a shared edge visits the cells on the
    /// south-east side only. A segment through a cell corner visits both edge-adjacent cells, then the diagonal one.
    /// Cells outside the box are left out; a segment that is not finite gives an empty list.
    #[must_use]
    pub fn cells_along(&self, a: [f64; 2], b: [f64; 2]) -> Vec<CellRef> {
        let mut visited = Vec::new();
        let all_finite = a.iter().chain(b.iter()).all(|value| value.is_finite());
        if !all_finite {
            return visited;
        }
        let origin_col = f64::from(self.adt_min_x) * f64::from(CHUNKS_PER_TILE);
        let origin_row = f64::from(self.adt_min_y) * f64::from(CHUNKS_PER_TILE);
        let to_cells = |point: [f64; 2]| {
            [
                (HALF_MAP_YD - point[1]) / CHUNK_YD - origin_col,
                (HALF_MAP_YD - point[0]) / CHUNK_YD - origin_row,
            ]
        };
        let width = f64::from(self.cols());
        let height = f64::from(self.rows());
        let Some((start, end)) = clip_segment(to_cells(a), to_cells(b), width, height) else {
            return visited;
        };
        self.walk(start, end, &mut visited);
        visited
    }

    /// Walks the cells under a segment already clipped to the box (Amanatides and Woo).
    fn walk(&self, start: [f64; 2], end: [f64; 2], visited: &mut Vec<CellRef>) {
        let delta = [end[0] - start[0], end[1] - start[1]];
        let step = [step_of(delta[0]), step_of(delta[1])];
        let mut at = [floor_cell(start[0]), floor_cell(start[1])];
        let last = [floor_cell(end[0]), floor_cell(end[1])];
        let t_delta = [1.0 / delta[0].abs(), 1.0 / delta[1].abs()];
        let mut t_max = [
            first_crossing(start[0], delta[0], at[0]),
            first_crossing(start[1], delta[1], at[1]),
        ];
        let mut remaining = (last[0] - at[0]).abs() + (last[1] - at[1]).abs();
        self.visit(at[0], at[1], visited);
        while remaining > 0 {
            let is_done_on_col = at[0] == last[0];
            let is_done_on_row = at[1] == last[1];
            let is_corner = !is_done_on_col && !is_done_on_row && same_crossing(t_max[0], t_max[1]);
            if is_corner {
                self.visit(at[0] + step[0], at[1], visited);
                self.visit(at[0], at[1] + step[1], visited);
                at = [at[0] + step[0], at[1] + step[1]];
                t_max = [t_max[0] + t_delta[0], t_max[1] + t_delta[1]];
                remaining -= 2;
            } else {
                let moves_col = !is_done_on_col && (is_done_on_row || t_max[0] < t_max[1]);
                let axis = usize::from(!moves_col);
                at[axis] += step[axis];
                t_max[axis] += t_delta[axis];
                remaining -= 1;
            }
            self.visit(at[0], at[1], visited);
        }
    }

    /// Appends the cell at `(col, row)` when it lies inside the box.
    fn visit(&self, col: i64, row: i64, visited: &mut Vec<CellRef>) {
        let (Ok(col), Ok(row)) = (u32::try_from(col), u32::try_from(row)) else {
            return;
        };
        if let Some(value) = self.cell(col, row) {
            visited.push(CellRef { col, row, value });
        }
    }
}

/// Returns whether two crossing parameters are the same instant, which means the segment goes through a corner.
#[allow(
    clippy::float_cmp,
    reason = "an exact tie is the corner case of the traversal; both values come from the same arithmetic"
)]
fn same_crossing(first: f64, second: f64) -> bool {
    first == second
}
