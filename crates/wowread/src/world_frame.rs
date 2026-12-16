//! The per-map world frame F and the transforms into it.
//!
//! F has `x` north, `y` west and `z` up, in unscaled yards, with its origin at the map centre (the north-west corner of
//! ADT `(32, 32)`). It is right-handed. The ADT key `(ax, ay)` grows east in `ax` and south in `ay`. Every transform
//! runs in `f64` and subtracts no baseline, compensates nothing and clamps nothing.

use crate::Key;
use crate::error::{Result, format_error};
use crate::m2::MddfEntry;
use crate::wmo::{ModfEntry, matmul3, rotation_matrix_y_x_z};
use crate::wmo_collision::WmoDoodadDef;

/// Side of one ADT in yards.
pub const TILE_YD: f64 = 1600.0 / 3.0;

/// Side of one `MCNK` chunk in yards.
pub const CHUNK_YD: f64 = TILE_YD / 16.0;

/// Terrain and liquid cell side in yards.
pub const UNIT_YD: f64 = CHUNK_YD / 8.0;

/// Distance from the map centre to the map's north and west edges.
pub const HALF_MAP_YD: f64 = 32.0 * TILE_YD;

/// Number of ADTs along each side of a map.
const GRID_SIDE: u8 = 64;

/// ADT on a map's 64 x 64 grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AdtCoord {
    /// Column, `0..=63`, growing east.
    pub x: u8,
    /// Row, `0..=63`, growing south.
    pub y: u8,
}

impl AdtCoord {
    /// Builds a validated ADT coordinate.
    ///
    /// # Arguments
    ///
    /// * `x` - Column, growing east.
    /// * `y` - Row, growing south.
    ///
    /// # Returns
    ///
    /// The coordinate.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when `x` or `y` is 64 or more.
    pub fn new(x: u8, y: u8) -> Result<Self> {
        if x >= GRID_SIDE || y >= GRID_SIDE {
            return Err(format_error(format!(
                "ADT coordinate ({x}, {y}) is outside the 64 x 64 grid"
            )));
        }
        Ok(Self { x, y })
    }

    /// Gives the north-west corner of the tile in F.
    ///
    /// # Returns
    ///
    /// `(HALF_MAP_YD - y * TILE_YD, HALF_MAP_YD - x * TILE_YD)`, the F `x` and `y` of the corner.
    #[must_use]
    pub fn corner(&self) -> (f64, f64) {
        (
            HALF_MAP_YD - f64::from(self.y) * TILE_YD,
            HALF_MAP_YD - f64::from(self.x) * TILE_YD,
        )
    }

    /// Gives the horizontal box of the tile in F.
    ///
    /// # Returns
    ///
    /// The box whose north-west corner is [`AdtCoord::corner`] and whose sides are `TILE_YD`.
    #[must_use]
    pub fn bounds(&self) -> HorizontalBox {
        let (max_x, max_y) = self.corner();
        HorizontalBox {
            min_x: max_x - TILE_YD,
            min_y: max_y - TILE_YD,
            max_x,
            max_y,
        }
    }

    /// Lists the neighbouring tiles that lie inside the grid.
    ///
    /// # Returns
    ///
    /// Up to 8 coordinates, ascending by `(y, x)`.
    #[must_use]
    pub fn neighbours(&self) -> Vec<AdtCoord> {
        let mut result = Vec::with_capacity(8);
        for y in self.y.saturating_sub(1)..=self.y.saturating_add(1).min(GRID_SIDE - 1) {
            for x in self.x.saturating_sub(1)..=self.x.saturating_add(1).min(GRID_SIDE - 1) {
                let is_self = x == self.x && y == self.y;
                if !is_self {
                    result.push(AdtCoord { x, y });
                }
            }
        }
        result
    }
}

/// A point in frame F.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WorldYards {
    /// North, in yards.
    pub x: f64,
    /// West, in yards.
    pub y: f64,
    /// Up, in yards.
    pub z: f64,
}

/// Axis-aligned horizontal box in F; `min_* <= max_*`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HorizontalBox {
    /// Smallest `x` (southern edge).
    pub min_x: f64,
    /// Smallest `y` (eastern edge).
    pub min_y: f64,
    /// Largest `x` (northern edge).
    pub max_x: f64,
    /// Largest `y` (western edge).
    pub max_y: f64,
}

impl HorizontalBox {
    /// Grows the box on every side.
    ///
    /// # Arguments
    ///
    /// * `margin_yd` - Distance to add on every side, in yards.
    ///
    /// # Returns
    ///
    /// The grown box.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when `margin_yd` is negative or not finite.
    pub fn expanded(&self, margin_yd: f64) -> Result<Self> {
        let is_valid = margin_yd.is_finite() && margin_yd >= 0.0;
        if !is_valid {
            return Err(format_error(format!(
                "box margin {margin_yd} must be finite and not negative"
            )));
        }
        Ok(Self {
            min_x: self.min_x - margin_yd,
            min_y: self.min_y - margin_yd,
            max_x: self.max_x + margin_yd,
            max_y: self.max_y + margin_yd,
        })
    }

    /// Tells whether two closed boxes share at least one point.
    ///
    /// # Arguments
    ///
    /// * `other` - The box to compare with.
    ///
    /// # Returns
    ///
    /// True when the boxes overlap or touch.
    #[must_use]
    pub fn intersects(&self, other: &HorizontalBox) -> bool {
        let overlaps_x = self.min_x <= other.max_x && other.min_x <= self.max_x;
        let overlaps_y = self.min_y <= other.max_y && other.min_y <= self.max_y;
        overlaps_x && overlaps_y
    }
}

/// Maps a file-frame position to F.
///
/// # Arguments
///
/// * `position` - `(east, up, south)` as stored in `MODF` and `MDDF`.
///
/// # Returns
///
/// The point in F: `x = HALF_MAP_YD - south`, `y = HALF_MAP_YD - east`, `z = up`.
#[must_use]
pub fn file_to_world(position: [f64; 3]) -> WorldYards {
    WorldYards {
        x: HALF_MAP_YD - position[2],
        y: HALF_MAP_YD - position[0],
        z: position[1],
    }
}

/// Maps a point in F back to the file frame; the inverse of [`file_to_world`].
///
/// # Arguments
///
/// * `point` - `[x, y, z]` in F.
///
/// # Returns
///
/// `(east, up, south)` as stored in `MODF` and `MDDF`: `east = HALF_MAP_YD - y`, `up = z`, `south = HALF_MAP_YD - x`.
#[must_use]
pub fn world_to_file(point: [f64; 3]) -> [f64; 3] {
    [HALF_MAP_YD - point[1], point[2], HALF_MAP_YD - point[0]]
}

/// Maps a `MODF` AABB in the file frame to an AABB in F.
///
/// # Arguments
///
/// * `min` - File-frame minimum `(east, up, south)`.
/// * `max` - File-frame maximum `(east, up, south)`.
///
/// # Returns
///
/// The F minimum and maximum. Min and max swap on `x` and `y` because the mapping reverses those axes.
#[must_use]
pub fn file_aabb_to_world(min: [f64; 3], max: [f64; 3]) -> (WorldYards, WorldYards) {
    let low = file_to_world([max[0], min[1], max[2]]);
    let high = file_to_world([min[0], max[1], min[2]]);
    (low, high)
}

/// Model reference from a placement or a doodad definition, before `cli` resolves paths.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ModelRef {
    /// The model's `FileDataID`.
    FileDataId(u32),
    /// The model's client path.
    Path(String),
}

/// A file a reader consumed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct FileKey {
    /// The file's `FileDataID`.
    pub file_id: u32,
    /// The CASC content key of the variant that was read.
    pub content_key: Key,
}

/// Quaternion convention of MODD doodads; the one value that lead check LC06 may change.
pub const DOODAD_QUATERNION_CONVENTION: QuaternionConvention = QuaternionConvention::XyzwActive;

/// Quaternion conventions that LC06 can select between.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuaternionConvention {
    /// Rotates by the unit quaternion `(x, y, z, w)`.
    XyzwActive,
    /// Rotates by the conjugate `(-x, -y, -z, w)`.
    XyzwConjugate,
}

/// Cyclic swizzle `(lx, ly, lz) -> (ly, lz, lx)` of model space into the file frame, determinant +1.
const SWIZZLE: [[f64; 3]; 3] = [[0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]];

/// Linear part of the file-to-F mapping `(e, u, s) -> (-s, -e, u)`, determinant +1.
const FILE_TO_F: [[f64; 3]; 3] = [[0.0, 0.0, -1.0], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0]];

/// Quaternion norm below which a doodad rotation falls back to the identity.
const MIN_QUATERNION_NORM: f64 = 1e-6;

/// Model-local to F affine transform: three rows of `[m0, m1, m2, translation]`, in `f64`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ModelTransform {
    /// Row `i` holds the linear part `[i][0..3]` and the translation `[i][3]`.
    rows: [[f64; 4]; 3],
}

/// Tells whether a doodad scale is used as stored: finite and positive.
fn scale_is_usable(scale: f32) -> bool {
    scale.is_finite() && scale > 0.0
}

/// Normalizes a quaternion `(x, y, z, w)` and gives its rotation matrix, or the identity for a degenerate one.
fn quaternion_matrix(quaternion: [f32; 4], convention: QuaternionConvention) -> [[f64; 3]; 3] {
    let identity = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let mut components = quaternion.map(f64::from);
    let norm = components
        .iter()
        .map(|value| value * value)
        .sum::<f64>()
        .sqrt();
    let is_usable = components.iter().all(|value| value.is_finite()) && norm >= MIN_QUATERNION_NORM;
    if !is_usable {
        return identity;
    }
    for value in &mut components {
        *value /= norm;
    }
    if convention == QuaternionConvention::XyzwConjugate {
        for value in &mut components[..3] {
            *value = -*value;
        }
    }
    let [qx, qy, qz, qw] = components;
    [
        [
            1.0 - 2.0 * (qy * qy + qz * qz),
            2.0 * (qx * qy - qz * qw),
            2.0 * (qx * qz + qy * qw),
        ],
        [
            2.0 * (qx * qy + qz * qw),
            1.0 - 2.0 * (qx * qx + qz * qz),
            2.0 * (qy * qz - qx * qw),
        ],
        [
            2.0 * (qx * qz - qy * qw),
            2.0 * (qy * qz + qx * qw),
            1.0 - 2.0 * (qx * qx + qy * qy),
        ],
    ]
}

impl ModelTransform {
    /// Builds the transform of a file placement: scale, swizzle, `Ry Rx Rz`, translate, then file to F.
    fn from_placement(position: [f64; 3], rotation_deg: [f64; 3], scale: f64) -> Self {
        let rotation = rotation_matrix_y_x_z(rotation_deg[0], rotation_deg[1], rotation_deg[2]);
        let file_linear = matmul3(&rotation, &SWIZZLE);
        let mut linear = matmul3(&FILE_TO_F, &file_linear);
        for row in &mut linear {
            for cell in row.iter_mut() {
                *cell *= scale;
            }
        }
        let origin = file_to_world(position);
        let transform = Self {
            rows: [
                [linear[0][0], linear[0][1], linear[0][2], origin.x],
                [linear[1][0], linear[1][1], linear[1][2], origin.y],
                [linear[2][0], linear[2][1], linear[2][2], origin.z],
            ],
        };
        transform.assert_orientation_preserved();
        transform
    }

    /// Asserts in debug builds that a finite transform keeps the orientation.
    fn assert_orientation_preserved(&self) {
        let determinant = self.determinant();
        let keeps_orientation = determinant > 0.0 || !determinant.is_finite();
        debug_assert!(
            keeps_orientation,
            "model transform determinant {determinant} is not positive"
        );
    }

    /// Builds the F transform of a WMO placement.
    ///
    /// # Arguments
    ///
    /// * `entry` - The `MODF` placement; `entry.scale` already follows the flag `0x4` rule.
    ///
    /// # Returns
    ///
    /// The model-local to F affine.
    #[must_use]
    pub fn from_modf(entry: &ModfEntry) -> Self {
        Self::from_placement(entry.position, entry.rotation_deg, entry.scale)
    }

    /// Builds the F transform of an M2 placement.
    ///
    /// # Arguments
    ///
    /// * `entry` - The `MDDF` placement; `entry.scale` is `raw / 1024`, with 0 meaning 1.0.
    ///
    /// # Returns
    ///
    /// The model-local to F affine.
    #[must_use]
    pub fn from_mddf(entry: &MddfEntry) -> Self {
        Self::from_placement(entry.position, entry.rotation_deg, entry.scale)
    }

    /// Builds the transform of a doodad inside a placed WMO: `parent * T(pos) * R(quat) * S(scale)`.
    ///
    /// The quaternion follows [`DOODAD_QUATERNION_CONVENTION`]. A degenerate quaternion or scale is replaced as
    /// [`ModelTransform::doodad_needs_fallback`] describes, so the determinant stays positive.
    ///
    /// # Arguments
    ///
    /// * `parent` - The transform of the WMO that holds the doodad.
    /// * `def` - The doodad definition, in WMO-local space.
    ///
    /// # Returns
    ///
    /// The doodad's model-local to F affine.
    #[must_use]
    pub fn doodad(parent: &ModelTransform, def: &WmoDoodadDef) -> Self {
        Self::doodad_with(parent, def, DOODAD_QUATERNION_CONVENTION)
    }

    /// Builds a doodad transform with an explicit quaternion convention.
    fn doodad_with(
        parent: &ModelTransform,
        def: &WmoDoodadDef,
        convention: QuaternionConvention,
    ) -> Self {
        let rotation = quaternion_matrix(def.rotation, convention);
        let uses_fallback = Self::doodad_needs_fallback(def);
        let scale = if uses_fallback && !scale_is_usable(def.scale) {
            1.0
        } else {
            f64::from(def.scale)
        };
        let local = Self {
            rows: [
                [
                    rotation[0][0] * scale,
                    rotation[0][1] * scale,
                    rotation[0][2] * scale,
                    f64::from(def.position[0]),
                ],
                [
                    rotation[1][0] * scale,
                    rotation[1][1] * scale,
                    rotation[1][2] * scale,
                    f64::from(def.position[1]),
                ],
                [
                    rotation[2][0] * scale,
                    rotation[2][1] * scale,
                    rotation[2][2] * scale,
                    f64::from(def.position[2]),
                ],
            ],
        };
        let composed = parent.compose(&local);
        composed.assert_orientation_preserved();
        composed
    }

    /// Gives `self * other`: `other` first, then `self`.
    fn compose(&self, other: &ModelTransform) -> Self {
        let mut rows = [[0.0_f64; 4]; 3];
        for (row, out_row) in rows.iter_mut().enumerate() {
            for (column, cell) in out_row.iter_mut().enumerate() {
                let mut sum = 0.0;
                for inner in 0..3 {
                    sum += self.rows[row][inner] * other.rows[inner][column];
                }
                if column == 3 {
                    sum += self.rows[row][3];
                }
                *cell = sum;
            }
        }
        Self { rows }
    }

    /// Tells whether [`ModelTransform::doodad`] replaces part of `def`.
    ///
    /// # Arguments
    ///
    /// * `def` - The doodad definition.
    ///
    /// # Returns
    ///
    /// True when the quaternion has a norm below 1e-6 or is not finite (identity rotation), or the scale is not finite
    /// or not positive (scale 1.0).
    #[must_use]
    pub fn doodad_needs_fallback(def: &WmoDoodadDef) -> bool {
        let components = def.rotation.map(f64::from);
        let norm = components
            .iter()
            .map(|value| value * value)
            .sum::<f64>()
            .sqrt();
        let has_bad_rotation =
            !components.iter().all(|value| value.is_finite()) || norm < MIN_QUATERNION_NORM;
        let has_bad_scale = !scale_is_usable(def.scale);
        has_bad_rotation || has_bad_scale
    }

    /// Applies the affine to a model-local vertex.
    ///
    /// # Arguments
    ///
    /// * `local` - The vertex in model space, z up, yards.
    ///
    /// # Returns
    ///
    /// The point in F.
    #[must_use]
    pub fn apply(&self, local: [f32; 3]) -> WorldYards {
        let input = local.map(f64::from);
        let mut out = [0.0_f64; 3];
        for (slot, row) in out.iter_mut().zip(&self.rows) {
            *slot = row[0] * input[0] + row[1] * input[1] + row[2] * input[2] + row[3];
        }
        WorldYards {
            x: out[0],
            y: out[1],
            z: out[2],
        }
    }

    /// Gives the determinant of the linear part.
    ///
    /// # Returns
    ///
    /// The determinant, positive for every valid input; debug builds assert it when a transform is built.
    #[must_use]
    pub fn determinant(&self) -> f64 {
        let m = &self.rows;
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AdtCoord, DOODAD_QUATERNION_CONVENTION, HALF_MAP_YD, HorizontalBox, ModelTransform,
        QuaternionConvention, TILE_YD, file_aabb_to_world, file_to_world, world_to_file,
    };
    use crate::WowReadError;
    use crate::m2::MddfEntry;
    use crate::test_fixtures::Xorshift64;
    use crate::wmo::ModfEntry;
    use crate::wmo::{ADT_SIZE_YARDS, rotation_matrix_y_x_z, transform_to_adt};
    use crate::wmo_collision::WmoDoodadDef;

    #[test]
    fn coordinates_inside_the_grid_are_accepted_and_outside_fail() {
        assert!(AdtCoord::new(63, 63).is_ok());
        assert!(AdtCoord::new(0, 0).is_ok());
        assert!(matches!(AdtCoord::new(64, 0), Err(WowReadError::Format(_))));
        assert!(matches!(AdtCoord::new(0, 64), Err(WowReadError::Format(_))));
        assert!(matches!(
            AdtCoord::new(255, 255),
            Err(WowReadError::Format(_))
        ));
    }

    #[test]
    fn corner_follows_the_map_centre_convention() {
        assert_eq!(AdtCoord::new(32, 32).unwrap().corner(), (0.0, 0.0));
        assert_eq!(
            AdtCoord::new(0, 0).unwrap().corner(),
            (HALF_MAP_YD, HALF_MAP_YD)
        );
        let (x, y) = AdtCoord::new(5, 7).unwrap().corner();
        assert!((x - (HALF_MAP_YD - 7.0 * TILE_YD)).abs() < 1e-9);
        assert!((y - (HALF_MAP_YD - 5.0 * TILE_YD)).abs() < 1e-9);
    }

    #[test]
    fn bounds_span_exactly_one_tile() {
        let bounds = AdtCoord::new(10, 20).unwrap().bounds();
        assert!((bounds.max_x - bounds.min_x - TILE_YD).abs() < 1e-9);
        assert!((bounds.max_y - bounds.min_y - TILE_YD).abs() < 1e-9);
        let (corner_x, corner_y) = AdtCoord::new(10, 20).unwrap().corner();
        assert_eq!((bounds.max_x, bounds.max_y), (corner_x, corner_y));
    }

    #[test]
    fn neighbours_stay_inside_the_grid_and_ascend_by_row_then_column() {
        let corner = AdtCoord::new(0, 0).unwrap().neighbours();
        assert_eq!(
            corner,
            vec![
                AdtCoord { x: 1, y: 0 },
                AdtCoord { x: 0, y: 1 },
                AdtCoord { x: 1, y: 1 }
            ]
        );
        assert_eq!(AdtCoord::new(63, 63).unwrap().neighbours().len(), 3);
        assert_eq!(AdtCoord::new(0, 30).unwrap().neighbours().len(), 5);
        assert_eq!(AdtCoord::new(30, 63).unwrap().neighbours().len(), 5);
        let inside = AdtCoord::new(30, 30).unwrap().neighbours();
        assert_eq!(inside.len(), 8);
        let keys: Vec<(u8, u8)> = inside.iter().map(|tile| (tile.y, tile.x)).collect();
        let mut sorted = keys.clone();
        sorted.sort_unstable();
        assert_eq!(keys, sorted);
        assert!(!inside.contains(&AdtCoord { x: 30, y: 30 }));
    }

    #[test]
    fn expanded_grows_every_side_and_rejects_bad_margins() {
        let base = HorizontalBox {
            min_x: 0.0,
            min_y: 1.0,
            max_x: 2.0,
            max_y: 3.0,
        };
        let grown = base.expanded(0.5).unwrap();
        assert_eq!(
            grown,
            HorizontalBox {
                min_x: -0.5,
                min_y: 0.5,
                max_x: 2.5,
                max_y: 3.5
            }
        );
        assert_eq!(base.expanded(0.0).unwrap(), base);
        assert!(matches!(base.expanded(-1.0), Err(WowReadError::Format(_))));
        assert!(matches!(
            base.expanded(f64::NAN),
            Err(WowReadError::Format(_))
        ));
        assert!(matches!(
            base.expanded(f64::INFINITY),
            Err(WowReadError::Format(_))
        ));
    }

    #[test]
    fn intersects_counts_touching_edges_and_rejects_gaps() {
        let first = HorizontalBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 1.0,
            max_y: 1.0,
        };
        let touching = HorizontalBox {
            min_x: 1.0,
            min_y: 0.0,
            max_x: 2.0,
            max_y: 1.0,
        };
        let corner = HorizontalBox {
            min_x: 1.0,
            min_y: 1.0,
            max_x: 2.0,
            max_y: 2.0,
        };
        let apart = HorizontalBox {
            min_x: 1.5,
            min_y: 0.0,
            max_x: 2.0,
            max_y: 1.0,
        };
        let apart_in_y = HorizontalBox {
            min_x: 0.0,
            min_y: 1.5,
            max_x: 1.0,
            max_y: 2.0,
        };
        assert!(first.intersects(&touching));
        assert!(touching.intersects(&first));
        assert!(first.intersects(&corner));
        assert!(!first.intersects(&apart));
        assert!(!first.intersects(&apart_in_y));
    }

    #[test]
    fn adjacent_tiles_touch_and_distant_tiles_do_not() {
        let tile = AdtCoord::new(10, 10).unwrap().bounds();
        let east = AdtCoord::new(11, 10).unwrap().bounds();
        let far = AdtCoord::new(13, 10).unwrap().bounds();
        assert!(tile.intersects(&east));
        assert!(!tile.intersects(&far));
    }

    #[test]
    fn file_positions_map_to_f() {
        let point = file_to_world([100.0, 25.0, 300.0]);
        assert_eq!(
            (point.x, point.y, point.z),
            (HALF_MAP_YD - 300.0, HALF_MAP_YD - 100.0, 25.0)
        );
        let origin = file_to_world([HALF_MAP_YD, 0.0, HALF_MAP_YD]);
        assert_eq!((origin.x, origin.y, origin.z), (0.0, 0.0, 0.0));
    }

    #[test]
    fn world_to_file_inverts_file_to_world() {
        let points = [
            [0.0, 0.0, 0.0],
            [100.0, 25.0, 300.0],
            [HALF_MAP_YD, -40.5, HALF_MAP_YD],
            [17000.0, 100.0, 17500.0],
            [2.0 * HALF_MAP_YD, 2000.0, 1.25],
        ];
        for point in points {
            let world = file_to_world(point);
            let back = world_to_file([world.x, world.y, world.z]);
            for axis in 0..3 {
                assert!(
                    (back[axis] - point[axis]).abs() < 1e-9,
                    "axis {axis} of {point:?} came back as {back:?}"
                );
            }
        }
    }

    #[test]
    fn file_aabb_swaps_min_and_max_on_x_and_y() {
        let (low, high) = file_aabb_to_world([100.0, 5.0, 300.0], [200.0, 9.0, 340.0]);
        assert_eq!(
            (low.x, low.y, low.z),
            (HALF_MAP_YD - 340.0, HALF_MAP_YD - 200.0, 5.0)
        );
        assert_eq!(
            (high.x, high.y, high.z),
            (HALF_MAP_YD - 300.0, HALF_MAP_YD - 100.0, 9.0)
        );
        assert!(low.x <= high.x && low.y <= high.y && low.z <= high.z);
    }

    fn modf(position: [f64; 3], rotation_deg: [f64; 3], scale: f64) -> ModfEntry {
        ModfEntry {
            file_data_id: None,
            name_path: None,
            unique_id: 1,
            position,
            rotation_deg,
            bounds_min: [0.0; 3],
            bounds_max: [0.0; 3],
            scale,
            raw_scale: 0,
            flags: 0,
            doodad_set: 0,
            name_set: 0,
        }
    }

    fn mddf(position: [f64; 3], rotation_deg: [f64; 3], scale: f64) -> MddfEntry {
        MddfEntry {
            file_data_id: None,
            name_path: None,
            unique_id: 1,
            position,
            rotation_deg,
            scale,
            raw_scale: 0,
            flags: 0,
        }
    }

    fn doodad_def(position: [f32; 3], rotation: [f32; 4], scale: f32) -> WmoDoodadDef {
        WmoDoodadDef {
            model: crate::world_frame::ModelRef::FileDataId(1),
            flags: 0,
            position,
            rotation,
            scale,
        }
    }

    fn random_in(rng: &mut Xorshift64, low: f64, high: f64) -> f64 {
        low + (high - low) * rng.next_f64()
    }

    fn random_point(rng: &mut Xorshift64) -> [f32; 3] {
        #[allow(clippy::cast_possible_truncation, reason = "test points are f32")]
        let draw = |rng: &mut Xorshift64| random_in(rng, -10.0, 10.0) as f32;
        [draw(rng), draw(rng), draw(rng)]
    }

    fn random_modf(rng: &mut Xorshift64) -> ModfEntry {
        let position = [
            random_in(rng, 0.0, 2.0 * HALF_MAP_YD),
            random_in(rng, -500.0, 2000.0),
            random_in(rng, 0.0, 2.0 * HALF_MAP_YD),
        ];
        let rotation = [
            random_in(rng, -360.0, 360.0),
            random_in(rng, -360.0, 360.0),
            random_in(rng, -360.0, 360.0),
        ];
        modf(position, rotation, random_in(rng, 0.1, 8.0))
    }

    #[test]
    fn identity_placement_maps_the_local_origin_to_the_file_position() {
        let position = [1234.5, 67.25, 8910.75];
        for transform in [
            ModelTransform::from_modf(&modf(position, [0.0; 3], 1.0)),
            ModelTransform::from_mddf(&mddf(position, [0.0; 3], 1.0)),
        ] {
            let origin = transform.apply([0.0, 0.0, 0.0]);
            assert_eq!(origin, file_to_world(position));
            assert!((transform.determinant() - 1.0).abs() < 1e-12);
        }
    }

    #[test]
    fn ry_90_rotates_local_x_the_way_transform_to_adt_does() {
        let position = [5000.0, 10.0, 6000.0];
        let transform = ModelTransform::from_mddf(&mddf(position, [0.0, 90.0, 0.0], 1.0));
        let moved = transform.apply([1.0, 0.0, 0.0]);
        let reference = transform_to_adt(&[[1.0, 0.0, 0.0]], 1.0, [0.0, 90.0, 0.0], position);
        let expected_x = HALF_MAP_YD - f64::from(reference.adt_y[0]) * TILE_YD;
        let expected_y = HALF_MAP_YD - f64::from(reference.adt_x[0]) * TILE_YD;
        assert!((moved.x - expected_x).abs() < 5e-3);
        assert!((moved.y - expected_y).abs() < 5e-3);
        assert!((moved.z - f64::from(reference.z_yards[0])).abs() < 5e-3);
        // Local +x becomes file east +1, which is F -y.
        let origin = transform.apply([0.0, 0.0, 0.0]);
        assert!((moved.y - origin.y + 1.0).abs() < 1e-9);
        assert!((moved.x - origin.x).abs() < 1e-9);
    }

    #[test]
    fn apply_agrees_with_transform_to_adt_on_seeded_placements() {
        let mut rng = Xorshift64::new(0x6C21);
        for case in 0..100 {
            let entry = random_modf(&mut rng);
            let point = random_point(&mut rng);
            let transform = ModelTransform::from_modf(&entry);
            let moved = transform.apply(point);
            let reference =
                transform_to_adt(&[point], entry.scale, entry.rotation_deg, entry.position);
            let expected = [
                HALF_MAP_YD - f64::from(reference.adt_y[0]) * ADT_SIZE_YARDS,
                HALF_MAP_YD - f64::from(reference.adt_x[0]) * ADT_SIZE_YARDS,
                f64::from(reference.z_yards[0]),
            ];
            for (actual, wanted) in [moved.x, moved.y, moved.z].into_iter().zip(expected) {
                let tolerance = 5e-3 + 1e-6 * wanted.abs();
                assert!(
                    (actual - wanted).abs() <= tolerance,
                    "case {case}: {actual} vs {wanted}"
                );
            }
            assert!(transform.determinant() > 0.0, "case {case}");
        }
    }

    #[test]
    fn the_linear_part_is_the_rotation_swizzle_and_scale_mapped_to_f() {
        let mut rng = Xorshift64::new(0x6C22);
        for case in 0..100 {
            let entry = random_modf(&mut rng);
            let transform = ModelTransform::from_modf(&entry);
            let rotation = rotation_matrix_y_x_z(
                entry.rotation_deg[0],
                entry.rotation_deg[1],
                entry.rotation_deg[2],
            );
            for column in 0..3 {
                let mut local = [0.0_f64; 3];
                local[column] = entry.scale;
                let swizzled = [local[1], local[2], local[0]];
                let mut file = [0.0_f64; 3];
                for (axis, slot) in file.iter_mut().enumerate() {
                    *slot = rotation[axis][0] * swizzled[0]
                        + rotation[axis][1] * swizzled[1]
                        + rotation[axis][2] * swizzled[2];
                }
                let in_f = [-file[2], -file[0], file[1]];
                for (row, wanted) in in_f.into_iter().enumerate() {
                    assert!(
                        (transform.rows[row][column] - wanted).abs() < 1e-9,
                        "case {case} row {row} column {column}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_doodad_in_a_scaled_wmo_lands_where_a_wmo_vertex_lands() {
        let parent =
            ModelTransform::from_modf(&modf([4000.0, 20.0, 9000.0], [10.0, 35.0, -20.0], 2.0));
        let def = doodad_def([1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], 1.0);
        let doodad = ModelTransform::doodad(&parent, &def);
        assert_eq!(doodad.apply([0.0; 3]), parent.apply([1.0, 0.0, 0.0]));
    }

    #[test]
    fn a_90_degree_quaternion_about_z_turns_doodad_x_into_wmo_y() {
        let parent = ModelTransform::from_modf(&modf([4000.0, 20.0, 9000.0], [0.0; 3], 2.0));
        let half = std::f32::consts::FRAC_1_SQRT_2;
        let def = doodad_def([0.0; 3], [0.0, 0.0, half, half], 1.0);
        let active = ModelTransform::doodad(&parent, &def).apply([1.0, 0.0, 0.0]);
        let wanted = parent.apply([0.0, 1.0, 0.0]);
        assert!((active.x - wanted.x).abs() < 1e-6);
        assert!((active.y - wanted.y).abs() < 1e-6);
        assert!((active.z - wanted.z).abs() < 1e-6);
        assert_eq!(
            DOODAD_QUATERNION_CONVENTION,
            QuaternionConvention::XyzwActive
        );
    }

    #[test]
    fn the_conjugate_convention_turns_doodad_x_into_wmo_minus_y() {
        let parent = ModelTransform::from_modf(&modf([4000.0, 20.0, 9000.0], [0.0; 3], 2.0));
        let half = std::f32::consts::FRAC_1_SQRT_2;
        let def = doodad_def([0.0; 3], [0.0, 0.0, half, half], 1.0);
        let conjugate =
            ModelTransform::doodad_with(&parent, &def, QuaternionConvention::XyzwConjugate)
                .apply([1.0, 0.0, 0.0]);
        let wanted = parent.apply([0.0, -1.0, 0.0]);
        assert!((conjugate.x - wanted.x).abs() < 1e-6);
        assert!((conjugate.y - wanted.y).abs() < 1e-6);
        assert!((conjugate.z - wanted.z).abs() < 1e-6);
    }

    #[test]
    fn the_public_transform_types_are_debug_clone_and_comparable() {
        fn assert_derives<T: std::fmt::Debug + Clone + PartialEq>() {}
        assert_derives::<ModelTransform>();
        assert_derives::<QuaternionConvention>();
    }

    #[test]
    fn a_non_unit_quaternion_is_normalized() {
        let parent = ModelTransform::from_modf(&modf([4000.0, 20.0, 9000.0], [0.0; 3], 1.0));
        let unit = doodad_def([0.0; 3], [0.0, 0.0, 0.5, 0.5], 1.0);
        let big = doodad_def([0.0; 3], [0.0, 0.0, 5.0, 5.0], 1.0);
        let from_unit = ModelTransform::doodad(&parent, &unit);
        let from_big = ModelTransform::doodad(&parent, &big);
        for row in 0..3 {
            for column in 0..4 {
                assert!((from_unit.rows[row][column] - from_big.rows[row][column]).abs() < 1e-9);
            }
        }
        assert!((from_big.determinant() - 1.0).abs() < 1e-9);
    }

    #[test]
    fn degenerate_doodads_fall_back_and_keep_a_positive_determinant() {
        let parent = ModelTransform::from_modf(&modf([4000.0, 20.0, 9000.0], [0.0; 3], 1.0));
        let identity = [0.0, 0.0, 0.0, 1.0];
        let cases = [
            doodad_def([0.0; 3], [0.0; 4], 1.0),
            doodad_def([0.0; 3], [f32::NAN, 0.0, 0.0, 1.0], 1.0),
            doodad_def([0.0; 3], [f32::INFINITY, 0.0, 0.0, 1.0], 1.0),
            doodad_def([0.0; 3], identity, 0.0),
            doodad_def([0.0; 3], identity, -2.0),
            doodad_def([0.0; 3], identity, f32::NAN),
            doodad_def([0.0; 3], identity, f32::INFINITY),
        ];
        let reference = ModelTransform::doodad(&parent, &doodad_def([0.0; 3], identity, 1.0));
        for def in &cases {
            assert!(ModelTransform::doodad_needs_fallback(def), "{def:?}");
            let transform = ModelTransform::doodad(&parent, def);
            assert!(transform.determinant() > 0.0, "{def:?}");
            assert_eq!(transform, reference, "{def:?}");
        }
    }

    #[test]
    fn a_valid_doodad_needs_no_fallback() {
        let def = doodad_def([1.0, 2.0, 3.0], [0.0, 0.0, 0.0, 1.0], 1.5);
        assert!(!ModelTransform::doodad_needs_fallback(&def));
        let tiny = doodad_def([0.0; 3], [0.0, 0.0, 0.0, 1.0e-5], 1.0);
        assert!(!ModelTransform::doodad_needs_fallback(&tiny));
        let too_small = doodad_def([0.0; 3], [0.0, 0.0, 0.0, 1.0e-7], 1.0);
        assert!(ModelTransform::doodad_needs_fallback(&too_small));
    }

    fn signed_volume(points: &[[f64; 3]; 4]) -> f64 {
        let edge = |to: usize| {
            [
                points[to][0] - points[0][0],
                points[to][1] - points[0][1],
                points[to][2] - points[0][2],
            ]
        };
        let (first, second, third) = (edge(1), edge(2), edge(3));
        let cross = [
            first[1] * second[2] - first[2] * second[1],
            first[2] * second[0] - first[0] * second[2],
            first[0] * second[1] - first[1] * second[0],
        ];
        cross[0] * third[0] + cross[1] * third[1] + cross[2] * third[2]
    }

    #[test]
    fn placements_and_doodads_keep_orientation_on_10000_seeded_cases() {
        let seed = 0x6C23_u64;
        let mut rng = Xorshift64::new(seed);
        for case in 0..10_000 {
            let parent = ModelTransform::from_modf(&random_modf(&mut rng));
            #[allow(clippy::cast_possible_truncation, reason = "doodad fields are f32")]
            let mut draw = |low: f64, high: f64| random_in(&mut rng, low, high) as f32;
            let mut quaternion = [
                draw(-1.0, 1.0),
                draw(-1.0, 1.0),
                draw(-1.0, 1.0),
                draw(-1.0, 1.0),
            ];
            let mut scale = draw(0.1, 6.0);
            let position = [draw(-50.0, 50.0), draw(-50.0, 50.0), draw(-50.0, 50.0)];
            match case % 10 {
                0 => quaternion = [0.0; 4],
                1 => quaternion[2] = f32::NAN,
                2 => scale = 0.0,
                3 => scale = -scale,
                4 => scale = f32::NAN,
                _ => {}
            }
            let def = doodad_def(position, quaternion, scale);
            let doodad = ModelTransform::doodad(&parent, &def);
            for (name, transform) in [("placement", parent), ("doodad", doodad)] {
                assert!(
                    transform.determinant() > 0.0,
                    "{name} determinant (seed {seed}, case {case})"
                );
                let local = [
                    random_point(&mut rng),
                    random_point(&mut rng),
                    random_point(&mut rng),
                    random_point(&mut rng),
                ];
                let before = signed_volume(&local.map(|point| point.map(f64::from)));
                if before.abs() < 1e-3 {
                    continue;
                }
                let after = signed_volume(&local.map(|point| {
                    let moved = transform.apply(point);
                    [moved.x, moved.y, moved.z]
                }));
                assert_eq!(
                    before > 0.0,
                    after > 0.0,
                    "{name} orientation (seed {seed}, case {case})"
                );
            }
        }
    }
}
