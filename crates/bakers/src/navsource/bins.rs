//! Uniform XY bins over the boxes of a collision gather: the lookup of the triangles and liquid cells that touch a
//! box, and the triangles above or below a point.

use navmesh::{BakeBox, NavError};
use wowread::world_frame::UNIT_YD;

use crate::collision::TileCollision;

use super::bake_box;

/// Most bins one grid may hold; a larger request box is a broken input, never a reason to allocate without bound.
const MAX_BINS: usize = 1 << 22;

/// Distance in yards by which a point may miss the edge of a triangle and still count as inside it.
const EDGE_TOLERANCE_YD: f64 = 1e-4;

/// Triangles whose horizontal area is below this many square yards have no height over a point.
const MIN_PROJECTED_AREA_SQ_YD: f64 = 1e-12;

/// A uniform grid of `UNIT_YD` bins over a box. Every item is inserted into the bins its horizontal box covers.
#[derive(Debug)]
pub(crate) struct AabbGrid {
    /// West-most `x` of the grid, the south edge.
    min_x: f64,
    /// East-most `y` of the grid.
    min_y: f64,
    /// Bins along `x`.
    columns: usize,
    /// Bins along `y`.
    rows: usize,
    /// Offsets into `entries`, one per bin plus one.
    starts: Vec<usize>,
    /// Item ids of every bin, bin after bin.
    entries: Vec<u32>,
    /// The horizontal box of each item as `[min_x, min_y, max_x, max_y]`.
    boxes: Vec<[f32; 4]>,
}

/// The index of the bin that holds `value`, clamped into `0..count`.
///
/// # Arguments
///
/// * `value` - The coordinate.
/// * `origin` - The coordinate of the first bin edge.
/// * `count` - The number of bins along the axis.
///
/// # Returns
///
/// The bin index; values below the grid go to bin 0 and values above it to the last bin.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "negative and NaN values return before the conversion, and a saturated value is clamped after it"
)]
fn bin_of(value: f64, origin: f64, count: usize) -> usize {
    let last = count.saturating_sub(1);
    let raw = ((value - origin) / UNIT_YD).floor();
    if raw.is_nan() || raw <= 0.0 {
        return 0;
    }
    // A float above `usize::MAX` saturates in the conversion, and `min` brings it back into the grid.
    let index = raw as usize;
    index.min(last)
}

impl AabbGrid {
    /// Builds the grid over `bounds` for the given item boxes.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The box the grid covers; items outside it are clamped into its edge bins.
    /// * `boxes` - One `[min_x, min_y, max_x, max_y]` per item; the item id is its position.
    ///
    /// # Returns
    ///
    /// The grid.
    ///
    /// # Errors
    ///
    /// `NavError::Input` when `bounds` is not finite or ordered, needs more than `MAX_BINS` bins, or `boxes` holds
    /// more items than a `u32` counts.
    pub(crate) fn new(bounds: &BakeBox, boxes: Vec<[f32; 4]>) -> Result<Self, NavError> {
        let values = [bounds.min_x, bounds.min_y, bounds.max_x, bounds.max_y];
        let is_finite = values.iter().all(|value| value.is_finite());
        let is_ordered = bounds.min_x <= bounds.max_x && bounds.min_y <= bounds.max_y;
        if !(is_finite && is_ordered) {
            return Err(NavError::Input(
                "the bounds of the collision are not an ordered finite box".to_string(),
            ));
        }
        if u32::try_from(boxes.len()).is_err() {
            return Err(NavError::Input(
                "the collision holds more items than a u32 counts".to_string(),
            ));
        }
        let columns = bins_along(bounds.max_x - bounds.min_x);
        let rows = bins_along(bounds.max_y - bounds.min_y);
        let total = columns.checked_mul(rows).filter(|bins| *bins <= MAX_BINS);
        let Some(total) = total else {
            return Err(NavError::Input(
                "the bounds of the collision need too many bins".to_string(),
            ));
        };
        let mut grid = Self {
            min_x: bounds.min_x,
            min_y: bounds.min_y,
            columns,
            rows,
            starts: vec![0; total + 1],
            entries: Vec::new(),
            boxes,
        };
        grid.fill(total);
        Ok(grid)
    }

    /// The inclusive range of bins that a box covers.
    ///
    /// # Arguments
    ///
    /// * `lo` - The lower `(x, y)` corner of the box.
    /// * `hi` - The upper `(x, y)` corner of the box.
    ///
    /// # Returns
    ///
    /// `(first column, last column, first row, last row)`, clamped into the grid.
    fn bin_range(&self, lo: (f64, f64), hi: (f64, f64)) -> (usize, usize, usize, usize) {
        (
            bin_of(lo.0, self.min_x, self.columns),
            bin_of(hi.0, self.min_x, self.columns),
            bin_of(lo.1, self.min_y, self.rows),
            bin_of(hi.1, self.min_y, self.rows),
        )
    }

    /// Counts the entries of every bin, then stores the item ids bin after bin.
    ///
    /// # Arguments
    ///
    /// * `total` - The number of items of the grid; ids run from 0 to `total - 1`.
    fn fill(&mut self, total: usize) {
        let mut counts = vec![0usize; total];
        for item in &self.boxes {
            let (c0, c1, r0, r1) = self.item_range(item);
            for row in r0..=r1 {
                for column in c0..=c1 {
                    counts[row * self.columns + column] += 1;
                }
            }
        }
        let mut running = 0usize;
        for (bin, count) in counts.iter().enumerate() {
            self.starts[bin] = running;
            running += count;
        }
        self.starts[total] = running;
        self.entries = vec![0; running];
        let mut cursor = self.starts.clone();
        for (id, item) in self.boxes.iter().enumerate() {
            let (c0, c1, r0, r1) = self.item_range(item);
            // The count was checked against `u32` in `new`.
            let id = u32::try_from(id).unwrap_or(u32::MAX);
            for row in r0..=r1 {
                for column in c0..=c1 {
                    let bin = row * self.columns + column;
                    self.entries[cursor[bin]] = id;
                    cursor[bin] += 1;
                }
            }
        }
    }

    /// The bin range of one item box.
    ///
    /// # Arguments
    ///
    /// * `item` - The item box as `[min x, min y, max x, max y]`.
    ///
    /// # Returns
    ///
    /// `(first column, last column, first row, last row)`, clamped into the grid.
    fn item_range(&self, item: &[f32; 4]) -> (usize, usize, usize, usize) {
        self.bin_range(
            (f64::from(item[0]), f64::from(item[1])),
            (f64::from(item[2]), f64::from(item[3])),
        )
    }

    /// The ids of the items whose box touches `window`, edges included.
    ///
    /// # Arguments
    ///
    /// * `window` - The closed box to test against.
    ///
    /// # Returns
    ///
    /// Item ids in ascending order, each once.
    pub(crate) fn query(&self, window: &BakeBox) -> Vec<u32> {
        let (c0, c1, r0, r1) =
            self.bin_range((window.min_x, window.min_y), (window.max_x, window.max_y));
        let mut found: Vec<u32> = Vec::new();
        for row in r0..=r1 {
            for column in c0..=c1 {
                let bin = row * self.columns + column;
                found.extend_from_slice(&self.entries[self.starts[bin]..self.starts[bin + 1]]);
            }
        }
        found.sort_unstable();
        found.dedup();
        found.retain(|&id| {
            let item = self.boxes.get(usize::try_from(id).unwrap_or(usize::MAX));
            item.is_some_and(|item| {
                f64::from(item[0]) <= window.max_x
                    && f64::from(item[2]) >= window.min_x
                    && f64::from(item[1]) <= window.max_y
                    && f64::from(item[3]) >= window.min_y
            })
        });
        found
    }
}

/// The number of bins that cover `span` yards, at least one.
///
/// # Arguments
///
/// * `span` - The length of the axis in yards.
///
/// # Returns
///
/// The bin count, at least one.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the span is finite and not negative; a huge span saturates and is refused by the bin cap"
)]
fn bins_along(span: f64) -> usize {
    let count = (span / UNIT_YD).ceil();
    (count as usize).max(1)
}

/// The triangles of a gather in `UNIT_YD` bins, for the lookup of the triangles that touch a box and of the
/// triangles over a point.
#[derive(Debug)]
pub(crate) struct TriangleBins<'a> {
    /// The gather the bins index.
    tc: &'a TileCollision,
    /// The grid of triangle boxes; the item id is the C1 triangle id.
    grid: AabbGrid,
}

/// The three corners of C1 triangle `id`.
///
/// # Arguments
///
/// * `tc` - The gather.
/// * `id` - The C1 triangle id.
///
/// # Returns
///
/// The corners, `None` when `id` or a vertex index points outside its list.
fn corners_of(tc: &TileCollision, id: usize) -> Option<[[f32; 3]; 3]> {
    let triangle = tc.triangles.get(id)?;
    let mut corners = [[0.0f32; 3]; 3];
    for (slot, vertex) in corners.iter_mut().zip(triangle) {
        let index = usize::try_from(*vertex).ok()?;
        *slot = *tc.vertices.get(index)?;
    }
    Some(corners)
}

impl<'a> TriangleBins<'a> {
    /// Bins the triangles of `tc` over its request box.
    ///
    /// # Arguments
    ///
    /// * `tc` - The gather; a triangle is inserted by its horizontal box.
    ///
    /// # Returns
    ///
    /// The bins.
    ///
    /// # Errors
    ///
    /// `NavError::Input` when a triangle indexes a vertex outside the vertex list or the box of `tc` cannot be
    /// binned.
    pub(crate) fn new(tc: &'a TileCollision) -> Result<Self, NavError> {
        let mut boxes = Vec::with_capacity(tc.triangles.len());
        for id in 0..tc.triangles.len() {
            let Some(corners) = corners_of(tc, id) else {
                return Err(NavError::Input(format!(
                    "triangle {id} indexes a vertex outside the vertex list"
                )));
            };
            let fold = |axis: usize, pick: fn(f32, f32) -> f32| {
                corners
                    .iter()
                    .map(|corner| corner[axis])
                    .reduce(pick)
                    .unwrap_or(0.0)
            };
            boxes.push([
                fold(0, f32::min),
                fold(1, f32::min),
                fold(0, f32::max),
                fold(1, f32::max),
            ]);
        }
        let grid = AabbGrid::new(&bake_box(&tc.bounds), boxes)?;
        Ok(Self { tc, grid })
    }

    /// The triangles whose horizontal box touches `window`.
    ///
    /// # Arguments
    ///
    /// * `window` - The closed box to test against.
    ///
    /// # Returns
    ///
    /// C1 triangle ids in ascending order, each once.
    pub(crate) fn in_box(&self, window: &BakeBox) -> Vec<u32> {
        self.grid.query(window)
    }

    /// The triangles whose horizontal projection holds the point, with the height of their plane there.
    ///
    /// # Arguments
    ///
    /// * `x` - The point's `x` in frame F.
    /// * `y` - The point's `y` in frame F.
    ///
    /// # Returns
    ///
    /// `(C1 triangle id, plane height)` in ascending id order. Edges count as inside within 1e-4 yards, and a
    /// triangle with no horizontal area (a vertical wall) is never listed.
    #[allow(dead_code, reason = "used by wwlk-encoder")]
    pub(crate) fn under(&self, x: f64, y: f64) -> Vec<(u32, f32)> {
        let window = BakeBox {
            min_x: x - EDGE_TOLERANCE_YD,
            min_y: y - EDGE_TOLERANCE_YD,
            max_x: x + EDGE_TOLERANCE_YD,
            max_y: y + EDGE_TOLERANCE_YD,
        };
        let mut hits = Vec::new();
        for id in self.grid.query(&window) {
            let corners = usize::try_from(id)
                .ok()
                .and_then(|slot| corners_of(self.tc, slot));
            let height = corners.and_then(|corners| plane_height(&corners, x, y));
            if let Some(height) = height {
                hits.push((id, height));
            }
        }
        hits
    }
}

/// The height of the plane of a triangle over a point.
///
/// # Arguments
///
/// * `corners` - The triangle corners.
/// * `x` - The point's x coordinate.
/// * `y` - The point's y coordinate.
///
/// # Returns
///
/// The height, `None` when the point is outside the triangle by more than the edge tolerance or the triangle has no
/// horizontal area.
fn plane_height(corners: &[[f32; 3]; 3], x: f64, y: f64) -> Option<f32> {
    let p = corners.map(|corner| (f64::from(corner[0]), f64::from(corner[1]), corner[2]));
    let twice_area = (p[1].0 - p[0].0) * (p[2].1 - p[0].1) - (p[1].1 - p[0].1) * (p[2].0 - p[0].0);
    if twice_area.abs() < MIN_PROJECTED_AREA_SQ_YD {
        return None;
    }
    let orientation = twice_area.signum();
    let mut weights = [0.0f64; 3];
    for edge in 0..3 {
        let from = p[edge];
        let to = p[(edge + 1) % 3];
        let length = (to.0 - from.0).hypot(to.1 - from.1);
        if length <= 0.0 {
            return None;
        }
        let cross = (to.0 - from.0) * (y - from.1) - (to.1 - from.1) * (x - from.0);
        let distance = orientation * cross / length;
        if distance < -EDGE_TOLERANCE_YD {
            return None;
        }
        // The weight of the corner opposite to this edge is the edge's share of the whole area.
        weights[(edge + 2) % 3] = cross / twice_area;
    }
    let height: f64 = weights
        .iter()
        .zip(&p)
        .map(|(weight, corner)| weight * f64::from(corner.2))
        .sum();
    // Heights are small yards; the narrowing keeps millimetres.
    #[allow(clippy::cast_possible_truncation, reason = "heights are small yards")]
    let narrowed = height as f32;
    Some(narrowed)
}

#[cfg(test)]
mod tests {
    use navmesh::BakeBox;

    use super::{AabbGrid, TriangleBins, plane_height};
    use crate::navsource::testkit;

    #[test]
    fn a_grid_returns_the_items_that_touch_a_window_once_and_in_order() {
        let bounds = BakeBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 40.0,
            max_y: 40.0,
        };
        let boxes = vec![
            [30.0, 30.0, 31.0, 31.0],
            [0.0, 0.0, 39.0, 39.0],
            [10.0, 10.0, 12.0, 12.0],
        ];
        let grid = AabbGrid::new(&bounds, boxes).unwrap();
        let window = BakeBox {
            min_x: 11.0,
            min_y: 11.0,
            max_x: 35.0,
            max_y: 35.0,
        };
        assert_eq!(grid.query(&window), vec![0, 1, 2]);
        let corner = BakeBox {
            min_x: 12.0,
            min_y: 12.0,
            max_x: 13.0,
            max_y: 13.0,
        };
        // Edges count: the third box ends at 12, the second covers the window.
        assert_eq!(grid.query(&corner), vec![1, 2]);
        let apart = BakeBox {
            min_x: 12.5,
            min_y: 12.5,
            max_x: 13.0,
            max_y: 13.0,
        };
        assert_eq!(grid.query(&apart), vec![1]);
    }

    #[test]
    fn a_window_in_the_same_bin_as_an_item_but_apart_from_it_finds_nothing() {
        let bounds = BakeBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 10.0,
            max_y: 10.0,
        };
        let grid = AabbGrid::new(&bounds, vec![[0.1, 0.1, 0.2, 0.2]]).unwrap();
        let apart = BakeBox {
            min_x: 0.6,
            min_y: 0.6,
            max_x: 0.9,
            max_y: 0.9,
        };
        assert!(grid.query(&apart).is_empty());
        let over = BakeBox {
            min_x: 0.15,
            min_y: 0.15,
            max_x: 0.9,
            max_y: 0.9,
        };
        assert_eq!(grid.query(&over), vec![0]);
    }

    #[test]
    fn a_grid_clamps_items_and_windows_outside_its_bounds() {
        let bounds = BakeBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 10.0,
            max_y: 10.0,
        };
        let grid = AabbGrid::new(&bounds, vec![[-50.0, -50.0, -40.0, -40.0]]).unwrap();
        let far = BakeBox {
            min_x: -45.0,
            min_y: -45.0,
            max_x: -41.0,
            max_y: -41.0,
        };
        assert_eq!(grid.query(&far), vec![0]);
        let inside = BakeBox {
            min_x: 1.0,
            min_y: 1.0,
            max_x: 2.0,
            max_y: 2.0,
        };
        assert!(grid.query(&inside).is_empty());
    }

    #[test]
    fn a_grid_refuses_bounds_that_are_not_a_finite_ordered_box() {
        let flipped = BakeBox {
            min_x: 5.0,
            min_y: 0.0,
            max_x: 1.0,
            max_y: 1.0,
        };
        assert!(AabbGrid::new(&flipped, Vec::new()).is_err());
        let infinite = BakeBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: f64::INFINITY,
            max_y: 1.0,
        };
        assert!(AabbGrid::new(&infinite, Vec::new()).is_err());
        let huge = BakeBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 1.0e9,
            max_y: 1.0e9,
        };
        assert!(AabbGrid::new(&huge, Vec::new()).is_err());
    }

    #[test]
    fn plane_height_interpolates_inside_and_on_the_edges_but_not_outside() {
        let corners = [[0.0, 0.0, 0.0], [10.0, 0.0, 10.0], [0.0, 10.0, 20.0]];
        let inside = plane_height(&corners, 2.0, 3.0).unwrap();
        assert!((inside - (2.0 + 6.0)).abs() < 1e-4, "{inside}");
        let on_edge = plane_height(&corners, 5.0, 0.0).unwrap();
        assert!((on_edge - 5.0).abs() < 1e-4);
        let at_corner = plane_height(&corners, 0.0, 0.0).unwrap();
        assert!(at_corner.abs() < 1e-4);
        assert!(plane_height(&corners, 5.5, 5.5).is_none());
        assert!(plane_height(&corners, -0.001, 1.0).is_none());
        let within_tolerance = plane_height(&corners, -0.00005, 1.0);
        assert!(within_tolerance.is_some());
        let clockwise = [corners[0], corners[2], corners[1]];
        let again = plane_height(&clockwise, 2.0, 3.0).unwrap();
        assert!((again - inside).abs() < 1e-5);
    }

    #[test]
    fn a_wall_has_no_height_over_a_point() {
        let wall = [[0.0, 0.0, 0.0], [10.0, 0.0, 0.0], [10.0, 0.0, 5.0]];
        assert!(plane_height(&wall, 5.0, 0.0).is_none());
        // Three distinct points on one vertical plane have no area either, though no edge is empty.
        let upright = [[0.0, 0.0, 0.0], [10.0, 0.0, 0.0], [5.0, 0.0, 5.0]];
        assert!(plane_height(&upright, 5.0, 0.0).is_none());
    }

    #[test]
    fn under_lists_every_triangle_over_the_point_with_its_height() {
        let tc = testkit::stacked_floors_collision();
        let bins = TriangleBins::new(&tc).unwrap();
        let hits = bins.under(-60.0, -40.0);
        let heights: Vec<f32> = hits.iter().map(|hit| hit.1).collect();
        assert_eq!(hits.len(), 2, "{hits:?}");
        assert!(heights.iter().any(|z| z.abs() < 1e-4));
        assert!(heights.iter().any(|z| (z - 6.0).abs() < 1e-4));
        assert!(hits[0].0 < hits[1].0);
        assert!(bins.under(-500.0, -500.0).is_empty());
        // On the diagonal both triangles of each floor hold the point, edges included.
        assert_eq!(bins.under(-60.0, -60.0).len(), 4);
        // A point just off the edge of a floor is inside by the edge tolerance, one further out is not.
        assert_eq!(bins.under(-100.00005, -60.0).len(), 2);
        assert!(bins.under(-100.01, -60.0).is_empty());
    }

    #[test]
    fn bins_refuse_a_triangle_that_indexes_outside_the_vertices() {
        let mut tc = testkit::stacked_floors_collision();
        tc.triangles[0][1] = 9_999;
        assert!(TriangleBins::new(&tc).is_err());
    }
}
