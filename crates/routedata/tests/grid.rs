//! R4 and the properties of the `WARG` area grid, through the public API.

use routedata::grid::{AreaGrid, CHUNK_YD, CellRef, GridError, HALF_MAP_YD, NO_ADT, TILE_YD};

/// An ADT whose chunk `(index_x, index_y)` holds `base + index_y * 16 + index_x`.
fn patterned_adt(base: u32) -> [u32; 256] {
    let mut ids = [0_u32; 256];
    for (index, slot) in ids.iter_mut().enumerate() {
        *slot = base + u32::try_from(index).expect("small");
    }
    ids
}

fn word(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn half(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

/// The world position of the middle of a cell.
fn center(grid: &AreaGrid, col: u32, row: u32) -> [f64; 2] {
    let [x_min, y_min, x_max, y_max] = grid.cell_box(col, row);
    [f64::midpoint(x_min, x_max), f64::midpoint(y_min, y_max)]
}

fn coords(cells: &[CellRef]) -> Vec<(u32, u32)> {
    cells.iter().map(|cell| (cell.col, cell.row)).collect()
}

#[test]
fn grid_constants_follow_part_00_table_2_1() {
    assert!((TILE_YD - 1600.0 / 3.0).abs() < 1e-12);
    assert!((HALF_MAP_YD - 32.0 * TILE_YD).abs() < 1e-9);
    assert!((CHUNK_YD - TILE_YD / 16.0).abs() < 1e-12);
    assert_eq!(NO_ADT, 0xFFFF_FFFF);
}

#[test]
fn golden_bytes_of_a_one_adt_grid_match_the_header_table() {
    let mut grid = AreaGrid::new(530, 3, 5, 1, 1).expect("box");
    grid.set_adt(3, 5, &patterned_adt(1000)).expect("inside");
    let bytes = grid.encode();
    assert_eq!(bytes.len(), 28 + 4 * 256);
    assert_eq!(&bytes[0..4], b"WARG");
    assert_eq!(word(&bytes, 4), 1);
    assert_eq!(word(&bytes, 8), 530);
    assert_eq!(half(&bytes, 12), 3);
    assert_eq!(half(&bytes, 14), 5);
    assert_eq!(half(&bytes, 16), 1);
    assert_eq!(half(&bytes, 18), 1);
    assert_eq!(word(&bytes, 20), 256);
    assert_eq!(word(&bytes, 24), 0);
    assert_eq!(word(&bytes, 28), 1000);
    assert_eq!(word(&bytes, 28 + 4 * 17), 1017);
    assert_eq!(word(&bytes, 28 + 4 * 255), 1255);
}

#[test]
fn new_grid_is_all_no_adt() {
    let grid = AreaGrid::new(1, 0, 0, 2, 1).expect("box");
    assert_eq!(grid.map_id(), 1);
    assert_eq!(grid.cell_count(), 32 * 16);
    assert_eq!((grid.cols(), grid.rows()), (32, 16));
    assert_eq!((grid.adt_min_x(), grid.adt_min_y()), (0, 0));
    assert_eq!(grid.cell(31, 15), Some(NO_ADT));
    assert_eq!(grid.cell(32, 0), None);
    assert_eq!(grid.cell(0, 16), None);
}

#[test]
fn encode_then_decode_is_identity() {
    let mut grid = AreaGrid::new(9001, 10, 20, 2, 2).expect("box");
    grid.set_adt(10, 20, &patterned_adt(100)).expect("inside");
    grid.set_adt(11, 21, &patterned_adt(5000)).expect("inside");
    let decoded = AreaGrid::decode(&grid.encode()).expect("decodes");
    assert_eq!(decoded, grid);
    assert_eq!(decoded.encode(), grid.encode());
}

#[test]
fn set_adt_places_chunks_row_major_from_the_north_west() {
    let mut grid = AreaGrid::new(1, 4, 6, 2, 2).expect("box");
    grid.set_adt(5, 7, &patterned_adt(0)).expect("inside");
    // ADT (5, 7) is column 1, row 1 of the box; chunk (index_x 3, index_y 2) is cell (16 + 3, 16 + 2).
    assert_eq!(grid.cell(19, 18), Some(2 * 16 + 3));
    assert_eq!(grid.cell(0, 0), Some(NO_ADT));
}

#[test]
fn set_adt_in_the_east_column_of_the_top_row_keeps_column_and_row_apart() {
    let mut grid = AreaGrid::new(1, 4, 6, 2, 2).expect("box");
    grid.set_adt(5, 6, &patterned_adt(0)).expect("inside");
    // ADT (5, 6) is column 1, row 0 of the box; chunk (index_x 3, index_y 2) is cell (16 + 3, 2).
    assert_eq!(grid.cell(19, 2), Some(2 * 16 + 3));
    assert_eq!(grid.cell(2, 19), Some(NO_ADT));
}

#[test]
fn set_adt_outside_the_box_is_rejected() {
    let mut grid = AreaGrid::new(1, 4, 6, 2, 2).expect("box");
    let ids = patterned_adt(0);
    for (ax, ay) in [(3, 6), (4, 5), (6, 6), (4, 8), (0, 0)] {
        assert_eq!(
            grid.set_adt(ax, ay, &ids),
            Err(GridError::OutsideBox { ax, ay })
        );
    }
}

#[test]
fn new_rejects_a_box_that_leaves_the_map() {
    assert!(matches!(
        AreaGrid::new(1, 0, 0, 0, 1),
        Err(GridError::Box { .. })
    ));
    assert!(matches!(
        AreaGrid::new(1, 0, 0, 1, 0),
        Err(GridError::Box { .. })
    ));
    assert!(matches!(
        AreaGrid::new(1, 64, 0, 1, 1),
        Err(GridError::Box { .. })
    ));
    assert!(matches!(
        AreaGrid::new(1, 63, 0, 2, 1),
        Err(GridError::Box { .. })
    ));
    assert!(matches!(
        AreaGrid::new(1, 0, 63, 1, 2),
        Err(GridError::Box { .. })
    ));
    assert!(matches!(
        AreaGrid::new(1, 0, 0, 65, 1),
        Err(GridError::Box { .. })
    ));
    let full = AreaGrid::new(1, 0, 0, 64, 64).expect("the whole map fits");
    assert_eq!(full.cell_count(), 1024 * 1024);
}

fn valid_bytes() -> Vec<u8> {
    AreaGrid::new(7, 1, 2, 1, 1).expect("box").encode()
}

#[test]
fn decode_rejects_bad_magic_version_box_and_size() {
    let good = valid_bytes();

    let mut bytes = good.clone();
    bytes[0] = b'X';
    assert_eq!(
        AreaGrid::decode(&bytes),
        Err(GridError::BadMagic { found: *b"XARG" })
    );

    let mut bytes = good.clone();
    bytes[4] = 2;
    assert_eq!(
        AreaGrid::decode(&bytes),
        Err(GridError::UnsupportedVersion { found: 2 })
    );

    let mut bytes = good.clone();
    bytes[16] = 0;
    assert!(matches!(
        AreaGrid::decode(&bytes),
        Err(GridError::Box { cols: 0, .. })
    ));

    let mut bytes = good.clone();
    bytes[12] = 64;
    assert!(matches!(
        AreaGrid::decode(&bytes),
        Err(GridError::Box { min_x: 64, .. })
    ));

    let mut bytes = good.clone();
    bytes[16] = 64;
    assert!(matches!(
        AreaGrid::decode(&bytes),
        Err(GridError::Box { cols: 64, .. })
    ));

    let truncated = &good[..good.len() - 1];
    assert_eq!(
        AreaGrid::decode(truncated),
        Err(GridError::Size {
            found: 28 + 4 * 256 - 1,
            expected: 28 + 4 * 256
        })
    );

    let mut longer = good.clone();
    longer.push(0);
    assert!(matches!(
        AreaGrid::decode(&longer),
        Err(GridError::Size { .. })
    ));

    assert_eq!(
        AreaGrid::decode(&good[..10]),
        Err(GridError::Size {
            found: 10,
            expected: 28
        })
    );
    assert!(matches!(
        AreaGrid::decode(&[]),
        Err(GridError::Size { found: 0, .. })
    ));
}

#[test]
fn decode_rejects_an_inconsistent_cell_count_and_a_reserved_word() {
    let mut bytes = valid_bytes();
    bytes[20] = 255;
    assert!(matches!(
        AreaGrid::decode(&bytes),
        Err(GridError::Size { .. })
    ));

    let mut bytes = valid_bytes();
    bytes[24] = 1;
    assert_eq!(
        AreaGrid::decode(&bytes),
        Err(GridError::Size {
            found: 1,
            expected: 0
        })
    );
}

#[test]
fn grid_errors_have_messages() {
    let message = GridError::OutsideBox { ax: 1, ay: 2 }.to_string();
    assert!(message.contains("(1, 2)"));
}

#[test]
fn cell_at_the_map_centre_corner_of_adt_32_32() {
    let grid = AreaGrid::new(1, 31, 31, 2, 2).expect("box");
    let on = grid.cell_at(0.0, 0.0).expect("inside");
    assert_eq!((on.col, on.row), (16, 16));
    let north_west = grid.cell_at(1e-6, 1e-6).expect("inside");
    assert_eq!((north_west.col, north_west.row), (15, 15));
    let south_east = grid.cell_at(-1e-6, -1e-6).expect("inside");
    assert_eq!((south_east.col, south_east.row), (16, 16));
}

#[test]
fn cell_at_the_corner_of_adt_30_21() {
    let grid = AreaGrid::new(1, 29, 20, 3, 3).expect("box");
    let x = HALF_MAP_YD - 21.0 * TILE_YD;
    let y = HALF_MAP_YD - 30.0 * TILE_YD;
    let on = grid.cell_at(x, y).expect("inside");
    // ADT (30, 21) is column 1, row 1 of the box.
    assert_eq!((on.col, on.row), (16, 16));
    let before = grid.cell_at(x + 1e-6, y + 1e-6).expect("inside");
    assert_eq!((before.col, before.row), (15, 15));
    let after = grid.cell_at(x - 1e-6, y - 1e-6).expect("inside");
    assert_eq!((after.col, after.row), (16, 16));
}

#[test]
fn cell_at_chunk_corners_splits_both_sides_of_each_edge() {
    let grid = AreaGrid::new(1, 10, 10, 1, 1).expect("box");
    let [x_min, y_min, x_max, y_max] = grid.cell_box(5, 7);
    let inside = grid
        .cell_at(f64::midpoint(x_min, x_max), f64::midpoint(y_min, y_max))
        .expect("inside");
    assert_eq!((inside.col, inside.row), (5, 7));
    let eps = 1e-6;
    for (x, y, col, row) in [
        (x_max - eps, y_max - eps, 5, 7),
        (x_min + eps, y_min + eps, 5, 7),
        (x_max + eps, y_max - eps, 5, 6),
        (x_max - eps, y_max + eps, 4, 7),
        (x_min - eps, y_min + eps, 5, 8),
        (x_min + eps, y_min - eps, 6, 7),
    ] {
        let cell = grid.cell_at(x, y).expect("inside");
        assert_eq!((cell.col, cell.row), (col, row), "at ({x}, {y})");
    }
}

#[test]
fn cell_at_reports_the_stored_value_and_rejects_outside_and_non_finite() {
    let mut grid = AreaGrid::new(1, 31, 31, 1, 1).expect("box");
    grid.set_adt(31, 31, &patterned_adt(10)).expect("inside");
    let [x, y] = center(&grid, 3, 2);
    let cell = grid.cell_at(x, y).expect("inside");
    assert_eq!(
        cell,
        CellRef {
            col: 3,
            row: 2,
            value: 10 + 2 * 16 + 3
        }
    );
    assert_eq!(grid.cell_at(HALF_MAP_YD * 2.0, 0.0), None);
    assert_eq!(grid.cell_at(0.0, -HALF_MAP_YD * 2.0), None);
    assert_eq!(grid.cell_at(x, HALF_MAP_YD * 2.0), None);
    assert_eq!(grid.cell_at(x, -HALF_MAP_YD * 2.0), None);
    assert_eq!(grid.cell_at(HALF_MAP_YD * 2.0, y), None);
    assert_eq!(grid.cell_at(-HALF_MAP_YD * 2.0, y), None);
    assert_eq!(grid.cell_at(f64::NAN, 0.0), None);
    assert_eq!(grid.cell_at(0.0, f64::INFINITY), None);
}

#[test]
fn cell_at_is_none_one_chunk_beyond_each_edge_of_the_box() {
    let grid = AreaGrid::new(1, 31, 31, 1, 1).expect("box");
    let [x, y] = center(&grid, 3, 2);
    let before = HALF_MAP_YD - 495.5 * CHUNK_YD;
    let after = HALF_MAP_YD - 512.5 * CHUNK_YD;
    assert_eq!(grid.cell_at(before, y), None, "row -1");
    assert_eq!(grid.cell_at(x, before), None, "column -1");
    assert_eq!(grid.cell_at(after, y), None, "row 16");
    assert_eq!(grid.cell_at(x, after), None, "column 16");
}

#[test]
fn cell_box_is_one_chunk_wide() {
    let grid = AreaGrid::new(1, 2, 3, 1, 1).expect("box");
    let [x_min, y_min, x_max, y_max] = grid.cell_box(0, 0);
    assert!((x_max - x_min - CHUNK_YD).abs() < 1e-9);
    assert!((y_max - y_min - CHUNK_YD).abs() < 1e-9);
    assert!((x_max - (HALF_MAP_YD - 3.0 * 16.0 * CHUNK_YD)).abs() < 1e-9);
    assert!((y_max - (HALF_MAP_YD - 2.0 * 16.0 * CHUNK_YD)).abs() < 1e-9);
}

fn big_grid() -> AreaGrid {
    AreaGrid::new(1, 20, 20, 2, 2).expect("box")
}

#[test]
fn cells_along_a_diagonal_through_a_corner_visits_both_neighbours() {
    let grid = big_grid();
    let from = center(&grid, 2, 2);
    let to = center(&grid, 3, 3);
    let cells = grid.cells_along(from, to);
    let mut found = coords(&cells);
    assert_eq!(found.first(), Some(&(2, 2)));
    assert_eq!(found.last(), Some(&(3, 3)));
    found.sort_unstable();
    assert_eq!(found, vec![(2, 2), (2, 3), (3, 2), (3, 3)]);
}

#[test]
fn cells_along_inside_one_cell_gives_that_cell() {
    let grid = big_grid();
    let [x_min, y_min, x_max, y_max] = grid.cell_box(4, 4);
    let from = [x_min + 0.1 * (x_max - x_min), y_min + 0.1 * (y_max - y_min)];
    let to = [x_min + 0.9 * (x_max - x_min), y_min + 0.9 * (y_max - y_min)];
    assert_eq!(coords(&grid.cells_along(from, to)), vec![(4, 4)]);
}

#[test]
fn cells_along_a_straight_run_visits_each_cell_once_in_order() {
    let grid = big_grid();
    let cells = grid.cells_along(center(&grid, 1, 5), center(&grid, 5, 5));
    assert_eq!(coords(&cells), vec![(1, 5), (2, 5), (3, 5), (4, 5), (5, 5)]);
    let back = grid.cells_along(center(&grid, 5, 5), center(&grid, 1, 5));
    assert_eq!(coords(&back), vec![(5, 5), (4, 5), (3, 5), (2, 5), (1, 5)]);
}

#[test]
fn cells_along_a_cell_border_stays_on_one_side_without_repeats() {
    let grid = big_grid();
    let [x_min, ..] = grid.cell_box(0, 3);
    let from = [x_min, center(&grid, 2, 3)[1]];
    let to = [x_min, center(&grid, 6, 3)[1]];
    let cells = grid.cells_along(from, to);
    let found = coords(&cells);
    assert_eq!(found.len(), 5);
    let row = found[0].1;
    assert!(row == 3 || row == 4, "row {row}");
    assert!(found.iter().all(|(_, other)| *other == row));
    let cols: Vec<u32> = found.iter().map(|(col, _)| *col).collect();
    assert_eq!(cols, vec![2, 3, 4, 5, 6]);
}

#[test]
fn cells_along_a_zero_length_segment_gives_one_cell() {
    let grid = big_grid();
    let point = center(&grid, 9, 8);
    assert_eq!(coords(&grid.cells_along(point, point)), vec![(9, 8)]);
    assert!(grid.cells_along([1e9, 1e9], [1e9, 1e9]).is_empty());
}

#[test]
fn cells_along_a_segment_leaving_the_box_keeps_the_cells_inside() {
    let grid = big_grid();
    let from = center(&grid, 30, 5);
    let to = [from[0], from[1] - 1.0e9];
    let cells = grid.cells_along(from, to);
    assert_eq!(coords(&cells), vec![(30, 5), (31, 5)]);
    let across = grid.cells_along([from[0], 1.0e9], [from[0], -1.0e9]);
    assert_eq!(across.len(), usize::try_from(grid.cols()).expect("small"));
}

#[test]
fn cells_along_outside_the_box_or_not_finite_is_empty() {
    let grid = big_grid();
    assert!(grid.cells_along([1e9, 1e9], [1e9, -1e9]).is_empty());
    assert!(grid.cells_along([f64::NAN, 0.0], [0.0, 0.0]).is_empty());
    assert!(
        grid.cells_along([0.0, 0.0], [f64::INFINITY, 0.0])
            .is_empty()
    );
}

#[test]
fn cells_along_carries_the_stored_values() {
    let mut grid = AreaGrid::new(1, 31, 31, 1, 1).expect("box");
    grid.set_adt(31, 31, &patterned_adt(70)).expect("inside");
    let cells = grid.cells_along(center(&grid, 0, 0), center(&grid, 2, 0));
    let values: Vec<u32> = cells.iter().map(|cell| cell.value).collect();
    assert_eq!(values, vec![70, 71, 72]);
}

/// A seeded generator (xorshift64*), so a failure replays.
struct Seeded(u64);

impl Seeded {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn unit(&mut self) -> f64 {
        f64::from(u32::try_from(self.next() >> 32).expect("32 bits")) / 4_294_967_296.0
    }

    fn below(&mut self, limit: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(limit).expect("small")).expect("small")
    }
}

#[test]
fn decode_never_panics_on_mutated_bytes() {
    let mut grid = AreaGrid::new(9, 2, 2, 1, 2).expect("box");
    grid.set_adt(2, 3, &patterned_adt(1)).expect("inside");
    let original = grid.encode();
    let mut random = Seeded(0x9E37_79B9_7F4A_7C15);
    for _ in 0..2000 {
        let mut bytes = original.clone();
        for _ in 0..=random.below(4) {
            let at = random.below(bytes.len());
            bytes[at] = u8::try_from(random.next() & 0xFF).expect("byte");
        }
        if random.below(4) == 0 {
            bytes.truncate(random.below(bytes.len() + 1));
        }
        let _ = AreaGrid::decode(&bytes);
    }
}

/// Whether the segment touches the rectangle, grown by `slack` on every side.
fn touches(a: [f64; 2], b: [f64; 2], rectangle: [f64; 4], slack: f64) -> bool {
    let low = [rectangle[0] - slack, rectangle[1] - slack];
    let high = [rectangle[2] + slack, rectangle[3] + slack];
    let mut enter = 0.0_f64;
    let mut leave = 1.0_f64;
    for axis in 0..2 {
        let delta = b[axis] - a[axis];
        if delta.abs() < 1e-12 {
            if a[axis] < low[axis] || a[axis] > high[axis] {
                return false;
            }
            continue;
        }
        let first = (low[axis] - a[axis]) / delta;
        let second = (high[axis] - a[axis]) / delta;
        enter = enter.max(first.min(second));
        leave = leave.min(first.max(second));
    }
    enter <= leave
}

#[test]
fn cells_along_random_segments_give_connected_distinct_crossed_cells() {
    let grid = AreaGrid::new(1, 30, 30, 2, 2).expect("box");
    let [x_low, y_low, _, _] = grid.cell_box(grid.cols() - 1, grid.rows() - 1);
    let [_, _, x_high, y_high] = grid.cell_box(0, 0);
    let mut random = Seeded(0xDEAD_BEEF_CAFE_F00D);
    let point = |random: &mut Seeded| {
        let margin = 100.0;
        [
            x_low - margin + random.unit() * (x_high - x_low + 2.0 * margin),
            y_low - margin + random.unit() * (y_high - y_low + 2.0 * margin),
        ]
    };
    for _ in 0..1000 {
        let a = point(&mut random);
        let b = point(&mut random);
        let cells = grid.cells_along(a, b);
        let found = coords(&cells);
        let mut unique = found.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), found.len(), "repeat for {a:?} {b:?}");
        for cell in &cells {
            let rectangle = grid.cell_box(cell.col, cell.row);
            assert!(
                touches(a, b, rectangle, 1e-6),
                "cell {cell:?} is not crossed by {a:?} {b:?}"
            );
        }
        // Independent enumeration: every cell the segment crosses by more than a hair must be returned.
        for col in 0..grid.cols() {
            for row in 0..grid.rows() {
                let rectangle = grid.cell_box(col, row);
                if touches(a, b, rectangle, -1e-6) {
                    assert!(
                        found.contains(&(col, row)),
                        "crossed cell ({col}, {row}) is missing for {a:?} {b:?}"
                    );
                }
            }
        }
        if found.len() > 1 {
            for (col, row) in &found {
                let has_neighbour = found.iter().any(|(other_col, other_row)| {
                    col.abs_diff(*other_col) + row.abs_diff(*other_row) == 1
                });
                assert!(
                    has_neighbour,
                    "cell ({col}, {row}) is isolated for {a:?} {b:?}"
                );
            }
        }
    }
}
