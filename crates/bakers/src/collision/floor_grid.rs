//! The floor search of a WMO liquid: the plane height of a face under a point, and a uniform bin grid over the faces
//! of one WMO placement.
//!
//! A liquid corner asks for the highest face that lies at or below the liquid surface under it. The grid bins the
//! faces by their horizontal AABB, so a query reads one bin instead of every face. The result equals a scan over all
//! faces, which the unit tests check against a brute-force twin.

use wowread::world_frame::UNIT_YD;

use super::FloorSource;
use super::liquid::LIQUID_FLOOR_ABOVE_TOLERANCE_YD;

/// Slack, in yards, of the horizontal containment test of a face, also the growth of a face's bin box.
pub(crate) const FACE_EDGE_TOLERANCE_YD: f64 = 1e-4;

/// A face whose normal has `abs(n.z)` below this share of `|n|` is vertical and never a floor.
const MIN_NORMAL_Z_SHARE: f64 = 0.01;

/// Most bins one grid may hold; a larger footprint makes the bins wider instead of more numerous.
const MAX_BINS: usize = 1 << 20;

/// One face of a WMO placement, transformed to frame F.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct FloorFace {
    /// Group index of the face inside its WMO.
    pub(crate) group: u16,
    /// The three corners `[x, y, z]` in F.
    pub(crate) corners: [[f64; 3]; 3],
}

/// Gives the height of the plane of a triangle under a point.
///
/// The triangle counts when its normal is not vertical (`abs(n.z) >= 0.01 * |n|`) and its horizontal projection holds
/// the point: every edge line lies at most [`FACE_EDGE_TOLERANCE_YD`] behind the point, and the point lies inside the
/// triangle's horizontal AABB grown by the same tolerance. Edges are inclusive.
///
/// # Arguments
///
/// * `corners` - The triangle corners `[x, y, z]` in F.
/// * `x` - The point's F x.
/// * `y` - The point's F y.
///
/// # Returns
///
/// The plane height at `(x, y)`, or `None` when the triangle is degenerate, vertical, not finite, or does not contain
/// the point.
pub(crate) fn plane_height(corners: &[[f64; 3]; 3], x: f64, y: f64) -> Option<f64> {
    let [p0, p1, p2] = corners;
    let first = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    let second = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    let normal = [
        first[1] * second[2] - first[2] * second[1],
        first[2] * second[0] - first[0] * second[2],
        first[0] * second[1] - first[1] * second[0],
    ];
    let length = (normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]).sqrt();
    let is_usable = length.is_finite() && length > 0.0;
    let is_vertical = normal[2].abs() < MIN_NORMAL_Z_SHARE * length;
    if !is_usable || is_vertical {
        return None;
    }
    let is_in_box = (0..2).all(|axis| {
        let point = if axis == 0 { x } else { y };
        let low = p0[axis].min(p1[axis]).min(p2[axis]) - FACE_EDGE_TOLERANCE_YD;
        let high = p0[axis].max(p1[axis]).max(p2[axis]) + FACE_EDGE_TOLERANCE_YD;
        point >= low && point <= high
    });
    if !is_in_box {
        return None;
    }
    let orientation = normal[2].signum();
    for (from, to) in [(p0, p1), (p1, p2), (p2, p0)] {
        let edge = [to[0] - from[0], to[1] - from[1]];
        let edge_length = edge[0].hypot(edge[1]);
        let cross = edge[0] * (y - from[1]) - edge[1] * (x - from[0]);
        let distance_inside = orientation * cross / edge_length;
        let is_behind_edge = distance_inside < -FACE_EDGE_TOLERANCE_YD;
        if is_behind_edge || distance_inside.is_nan() {
            return None;
        }
    }
    let height = p0[2] - (normal[0] * (x - p0[0]) + normal[1] * (y - p0[1])) / normal[2];
    height.is_finite().then_some(height)
}

/// Converts p0 non-negative bin position to an index.
///
/// # Arguments
///
/// * `position` - The position in bins, already offset by the grid origin.
/// * `count` - Number of bins on that axis.
///
/// # Returns
///
/// The bin index, or `None` when `position` is outside `0..count` or not a number.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the value is checked to be an integral float inside 0..count before the cast"
)]
fn bin_of(position: f64, count: usize) -> Option<usize> {
    let floored = position.floor();
    let limit = f64::from(u32::try_from(count).unwrap_or(u32::MAX));
    let is_inside = floored >= 0.0 && floored < limit;
    is_inside.then_some(floored as usize)
}

/// A uniform bin grid over the usable faces of one WMO placement.
#[derive(Debug)]
pub(crate) struct FloorGrid {
    /// The usable faces, in input order.
    faces: Vec<FloorFace>,
    /// Horizontal position of the grid's minimum corner.
    origin: [f64; 2],
    /// Side of one bin in yards.
    cell: f64,
    /// Bins along x.
    columns: usize,
    /// Bins along y.
    rows: usize,
    /// For each bin, the indices into `faces` of the faces whose grown AABB meets it, ascending.
    bins: Vec<Vec<u32>>,
}

impl FloorGrid {
    /// Builds the grid.
    ///
    /// A face with a non-finite corner, a degenerate projection or a vertical normal is dropped. Each other face is
    /// inserted in every bin its horizontal AABB, grown by [`FACE_EDGE_TOLERANCE_YD`], meets. Bins are `UNIT_YD` wide,
    /// or a power-of-two multiple of it when the footprint would need more than about a million bins.
    ///
    /// # Arguments
    ///
    /// * `faces` - The transformed faces of the placement.
    ///
    /// # Returns
    ///
    /// The grid; an empty one when no face is usable.
    pub(crate) fn build(faces: Vec<FloorFace>) -> Self {
        let usable: Vec<FloorFace> = faces.into_iter().filter(is_usable_face).collect();
        let mut low = [f64::INFINITY; 2];
        let mut high = [f64::NEG_INFINITY; 2];
        for face in &usable {
            for corner in &face.corners {
                for axis in 0..2 {
                    low[axis] = low[axis].min(corner[axis] - FACE_EDGE_TOLERANCE_YD);
                    high[axis] = high[axis].max(corner[axis] + FACE_EDGE_TOLERANCE_YD);
                }
            }
        }
        if usable.is_empty() {
            return Self {
                faces: usable,
                origin: [0.0; 2],
                cell: UNIT_YD,
                columns: 0,
                rows: 0,
                bins: Vec::new(),
            };
        }
        let mut cell = UNIT_YD;
        let (columns, rows) = loop {
            let columns = bins_along(high[0] - low[0], cell);
            let rows = bins_along(high[1] - low[1], cell);
            let total = columns.saturating_mul(rows);
            if total <= MAX_BINS {
                break (columns, rows);
            }
            cell *= 2.0;
        };
        let mut grid = Self {
            faces: usable,
            origin: low,
            cell,
            columns,
            rows,
            bins: vec![Vec::new(); columns * rows],
        };
        grid.fill();
        grid
    }

    /// Inserts every face in the bins its grown AABB meets.
    fn fill(&mut self) {
        for (id, face) in self.faces.iter().enumerate() {
            let Ok(id) = u32::try_from(id) else {
                break;
            };
            let mut face_low = [f64::INFINITY; 2];
            let mut face_high = [f64::NEG_INFINITY; 2];
            for corner in &face.corners {
                for axis in 0..2 {
                    face_low[axis] = face_low[axis].min(corner[axis] - FACE_EDGE_TOLERANCE_YD);
                    face_high[axis] = face_high[axis].max(corner[axis] + FACE_EDGE_TOLERANCE_YD);
                }
            }
            let first_column = bin_of((face_low[0] - self.origin[0]) / self.cell, self.columns);
            let last_column = bin_of((face_high[0] - self.origin[0]) / self.cell, self.columns);
            let first_row = bin_of((face_low[1] - self.origin[1]) / self.cell, self.rows);
            let last_row = bin_of((face_high[1] - self.origin[1]) / self.cell, self.rows);
            let (Some(first_column), Some(last_column), Some(first_row), Some(last_row)) =
                (first_column, last_column, first_row, last_row)
            else {
                continue;
            };
            for row in first_row..=last_row {
                for column in first_column..=last_column {
                    self.bins[row * self.columns + column].push(id);
                }
            }
        }
    }

    /// Gives the highest face height under a point that does not pass a surface.
    ///
    /// # Arguments
    ///
    /// * `x` - The point's F x.
    /// * `y` - The point's F y.
    /// * `surface` - The liquid surface height at the point.
    /// * `group` - When set, only faces of that group count.
    ///
    /// # Returns
    ///
    /// The highest plane height at the point that is at most `surface + LIQUID_FLOOR_ABOVE_TOLERANCE_YD`, or `None`.
    /// A point outside the grid finds nothing.
    pub(crate) fn highest_below(
        &self,
        x: f64,
        y: f64,
        surface: f64,
        group: Option<u16>,
    ) -> Option<f64> {
        let column = bin_of((x - self.origin[0]) / self.cell, self.columns)?;
        let row = bin_of((y - self.origin[1]) / self.cell, self.rows)?;
        let limit = surface + f64::from(LIQUID_FLOOR_ABOVE_TOLERANCE_YD);
        let mut best: Option<f64> = None;
        for &id in &self.bins[row * self.columns + column] {
            let face = &self.faces[usize::try_from(id).unwrap_or(usize::MAX)];
            if group.is_some_and(|wanted| wanted != face.group) {
                continue;
            }
            let Some(height) = plane_height(&face.corners, x, y) else {
                continue;
            };
            if height <= limit {
                best = Some(best.map_or(height, |current| current.max(height)));
            }
        }
        best
    }

    /// Tells whether any usable face of the placement lies over a point, at any height.
    ///
    /// # Arguments
    ///
    /// * `x` - The point's F x.
    /// * `y` - The point's F y.
    ///
    /// # Returns
    ///
    /// True when the plane of at least one face holds `(x, y)`; false for a point outside the grid.
    pub(crate) fn has_face_at(&self, x: f64, y: f64) -> bool {
        let (Some(column), Some(row)) = (
            bin_of((x - self.origin[0]) / self.cell, self.columns),
            bin_of((y - self.origin[1]) / self.cell, self.rows),
        ) else {
            return false;
        };
        self.bins[row * self.columns + column].iter().any(|&id| {
            let face = &self.faces[usize::try_from(id).unwrap_or(usize::MAX)];
            plane_height(&face.corners, x, y).is_some()
        })
    }

    /// Runs the two WMO-face passes under a point.
    ///
    /// # Arguments
    ///
    /// * `x` - The point's F x.
    /// * `y` - The point's F y.
    /// * `surface` - The liquid surface height at the point.
    /// * `group` - The group that holds the liquid.
    ///
    /// # Returns
    ///
    /// The floor of the first pass that finds one: the faces of `group` ([`FloorSource::GroupFaces`]), then every face
    /// of the placement ([`FloorSource::PlacementFaces`]); `None` when neither does.
    pub(crate) fn find_floor(
        &self,
        x: f64,
        y: f64,
        surface: f64,
        group: u16,
    ) -> Option<(f64, FloorSource)> {
        if let Some(height) = self.highest_below(x, y, surface, Some(group)) {
            return Some((height, FloorSource::GroupFaces));
        }
        let height = self.highest_below(x, y, surface, None)?;
        Some((height, FloorSource::PlacementFaces))
    }
}

/// Tells whether a face can ever be a floor: finite, not degenerate, not vertical.
///
/// # Arguments
///
/// * `face` - The face.
///
/// # Returns
///
/// True when the face has a finite, non-vertical plane.
fn is_usable_face(face: &FloorFace) -> bool {
    let is_finite = face.corners.iter().flatten().all(|value| value.is_finite());
    if !is_finite {
        return false;
    }
    let [a, b, c] = face.corners;
    let centre_x = (a[0] + b[0] + c[0]) / 3.0;
    let centre_y = (a[1] + b[1] + c[1]) / 3.0;
    plane_height(&face.corners, centre_x, centre_y).is_some()
}

/// Counts the bins that cover a span.
///
/// # Arguments
///
/// * `span` - The span in yards, at least 0.
/// * `cell` - The bin side in yards.
///
/// # Returns
///
/// The number of bins, at least 1.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the span is finite and non-negative, and the result is bounded by the caller's bin cap loop"
)]
fn bins_along(span: f64, cell: f64) -> usize {
    let bins = (span / cell).ceil() + 1.0;
    if bins.is_finite() && bins < f64::from(u32::MAX) {
        bins as usize
    } else {
        usize::MAX
    }
}

/// Scans every face of a list, the brute-force twin of [`FloorGrid::highest_below`].
///
/// # Arguments
///
/// * `faces` - The faces.
/// * `x` - The point's F x.
/// * `y` - The point's F y.
/// * `surface` - The liquid surface height at the point.
/// * `group` - When set, only faces of that group count.
///
/// # Returns
///
/// The highest plane height at the point that is at most `surface + LIQUID_FLOOR_ABOVE_TOLERANCE_YD`, or `None`.
#[cfg(test)]
pub(crate) fn brute_highest_below(
    faces: &[FloorFace],
    x: f64,
    y: f64,
    surface: f64,
    group: Option<u16>,
) -> Option<f64> {
    let limit = surface + f64::from(LIQUID_FLOOR_ABOVE_TOLERANCE_YD);
    faces
        .iter()
        .filter(|face| group.is_none_or(|wanted| wanted == face.group))
        .filter_map(|face| plane_height(&face.corners, x, y))
        .filter(|&height| height <= limit)
        .fold(None, |best: Option<f64>, height| {
            Some(best.map_or(height, |current| current.max(height)))
        })
}

/// Runs the two WMO-face passes over a plain list, the brute-force twin of [`FloorGrid::find_floor`].
///
/// # Arguments
///
/// * `faces` - The faces.
/// * `x` - The point's F x.
/// * `y` - The point's F y.
/// * `surface` - The liquid surface height at the point.
/// * `group` - The group that holds the liquid.
///
/// # Returns
///
/// The floor and the pass that found it, or `None`.
#[cfg(test)]
pub(crate) fn brute_find_floor(
    faces: &[FloorFace],
    x: f64,
    y: f64,
    surface: f64,
    group: u16,
) -> Option<(f64, FloorSource)> {
    if let Some(height) = brute_highest_below(faces, x, y, surface, Some(group)) {
        return Some((height, FloorSource::GroupFaces));
    }
    let height = brute_highest_below(faces, x, y, surface, None)?;
    Some((height, FloorSource::PlacementFaces))
}

#[cfg(test)]
mod tests;
