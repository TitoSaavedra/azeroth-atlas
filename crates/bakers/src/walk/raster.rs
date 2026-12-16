//! The C1 side of the texel rule, the raster classes and their run-length coding.

use navmesh::{AdtProbe, NavSettings, SurfaceArea, WorldPoint, classify_slope};
use wowread::world_frame::AdtCoord;

use crate::collision::{TileCollision, TriangleOrigin, narrow_f32};
use crate::navsource::bins::{AabbGrid, TriangleBins, plane_height};
use crate::navsource::{InputSource, bake_box, liquid_triangles};

use super::{RASTER_SIDE, RASTER_TEXELS, TEXEL_YD, WalkError};

/// Cells of the terrain grid along one ADT side.
const CELLS_PER_SIDE: usize = 128;

/// Texels along one terrain cell.
const TEXELS_PER_CELL: usize = RASTER_SIDE / CELLS_PER_SIDE;

/// Distance in yards by which a point may miss a liquid triangle and still lie on it.
const EDGE_TOLERANCE_YD: f64 = 1e-4;

/// Class of a texel with no terrain chunk.
pub(crate) const CLASS_VOID: u8 = 0;

/// Class of a texel above the maximum slope.
pub(crate) const CLASS_TOO_STEEP: u8 = 16;

/// Class of a texel in a hole cell.
pub(crate) const CLASS_HOLE: u8 = 17;

/// Class of a texel with terrain where the bake left no polygon.
pub(crate) const CLASS_OBSTRUCTED: u8 = 18;

/// Longest run of one record.
const MAX_RUN: usize = 65_535;

/// One liquid surface triangle of the gather.
#[derive(Debug)]
struct LiquidTriangle {
    /// The corners in frame F.
    corners: [[f32; 3]; 3],
    /// The index of the cell in `TileCollision::liquids`.
    cell: usize,
}

/// The C1 side of the texel rule for one ADT, built once: its triangle bins, its liquid surface triangles and its
/// hole cells.
#[derive(Debug)]
pub struct TexelGrid<'a> {
    /// The gather.
    tc: &'a TileCollision,
    /// North-west corner of the ADT in frame F.
    corner: (f64, f64),
    /// The bake settings.
    settings: NavSettings,
    /// The triangles of the gather in bins.
    bins: TriangleBins<'a>,
    /// The liquid surface triangles.
    liquid: Vec<LiquidTriangle>,
    /// The liquid surface triangles in bins; the item id is the position in `liquid`.
    liquid_grid: AabbGrid,
    /// Whether each terrain cell of the ADT is a hole, row-major over 128 by 128 cells.
    holes: Vec<bool>,
}

impl<'a> TexelGrid<'a> {
    /// Builds the lookup of the texel rule for one ADT.
    ///
    /// # Arguments
    ///
    /// * `tc` - The collision gather of the ADT and its halo.
    /// * `adt` - The ADT the raster covers.
    /// * `settings` - The bake settings; the liquid depths and the maximum slope come from them.
    ///
    /// # Returns
    ///
    /// The grid.
    ///
    /// # Errors
    ///
    /// `WalkError::Input` when the gather breaks an invariant of C1 (a source count that differs from the triangle
    /// count, a vertex index out of range, a value that is not finite) or its box cannot be binned.
    pub fn new(
        tc: &'a TileCollision,
        adt: navmesh::AdtKey,
        settings: &NavSettings,
    ) -> Result<Self, WalkError> {
        let items =
            liquid_triangles(tc, settings).map_err(|error| WalkError::Input(error.to_string()))?;
        let bins = TriangleBins::new(tc).map_err(|error| WalkError::Input(error.to_string()))?;
        let liquid: Vec<LiquidTriangle> = items
            .iter()
            .map(|item| LiquidTriangle {
                corners: item.v.map(|point| [point.x, point.y, point.z]),
                cell: match item.source {
                    InputSource::Liquid(index) => usize::try_from(index).unwrap_or(usize::MAX),
                    InputSource::Collision(_) => usize::MAX,
                },
            })
            .collect();
        let boxes = liquid
            .iter()
            .map(|triangle| box_of(&triangle.corners))
            .collect();
        let liquid_grid = AabbGrid::new(&bake_box(&tc.bounds), boxes)
            .map_err(|error| WalkError::Input(error.to_string()))?;
        Ok(Self {
            tc,
            corner: adt.corner(),
            settings: *settings,
            bins,
            liquid,
            liquid_grid,
            holes: hole_cells(tc, adt),
        })
    }

    /// The centre of a texel in frame F.
    ///
    /// # Arguments
    ///
    /// * `row` - Texel row, north to south.
    /// * `col` - Texel column, west to east.
    ///
    /// # Returns
    ///
    /// `(x, y)` narrowed to `f32`.
    pub(crate) fn centre(&self, row: u16, col: u16) -> (f32, f32) {
        let south = (f64::from(row) + 0.5) * TEXEL_YD;
        let east = (f64::from(col) + 0.5) * TEXEL_YD;
        (
            narrow_f32(self.corner.0 - south),
            narrow_f32(self.corner.1 - east),
        )
    }

    /// The C1 terrain triangle that holds a point, the highest one when several do.
    ///
    /// # Arguments
    ///
    /// * `x` - Frame F `x`.
    /// * `y` - Frame F `y`.
    ///
    /// # Returns
    ///
    /// The triangle id and the height of its plane, `None` when no terrain triangle lies over the point.
    pub(crate) fn terrain_under(&self, x: f64, y: f64) -> Option<(u32, f32)> {
        let mut best: Option<(u32, f32)> = None;
        for (id, height) in self.bins.under(x, y) {
            let slot = usize::try_from(id).unwrap_or(usize::MAX);
            let is_terrain = self.tc.sources.get(slot).is_some_and(|source| {
                matches!(
                    source.origin(),
                    TriangleOrigin::Terrain | TriangleOrigin::TerrainImpassable
                )
            });
            let is_higher = best.is_none_or(|(_, held)| height > held);
            if is_terrain && is_higher {
                best = Some((id, height));
            }
        }
        best
    }

    /// Every C1 triangle over a point, with its plane height.
    ///
    /// # Arguments
    ///
    /// * `x` - Frame F `x`.
    /// * `y` - Frame F `y`.
    ///
    /// # Returns
    ///
    /// `(triangle id, plane height)` in ascending id order.
    pub(crate) fn solids_under(&self, x: f64, y: f64) -> Vec<(u32, f32)> {
        self.bins.under(x, y)
    }

    /// The liquid surface triangles over a point.
    ///
    /// # Arguments
    ///
    /// * `x` - Frame F `x`.
    /// * `y` - Frame F `y`.
    ///
    /// # Returns
    ///
    /// `(position in the liquid list, surface height)` for each triangle that holds the point.
    pub(crate) fn liquids_under(&self, x: f64, y: f64) -> Vec<(usize, f32)> {
        let window = navmesh::BakeBox {
            min_x: x - EDGE_TOLERANCE_YD,
            min_y: y - EDGE_TOLERANCE_YD,
            max_x: x + EDGE_TOLERANCE_YD,
            max_y: y + EDGE_TOLERANCE_YD,
        };
        let mut hits = Vec::new();
        for id in self.liquid_grid.query(&window) {
            let slot = usize::try_from(id).unwrap_or(usize::MAX);
            let height = self
                .liquid
                .get(slot)
                .and_then(|triangle| plane_height(&triangle.corners, x, y));
            if let Some(height) = height {
                hits.push((slot, height));
            }
        }
        hits
    }

    /// The liquid cell and area of a liquid surface triangle.
    ///
    /// # Arguments
    ///
    /// * `slot` - Position in the liquid list, from [`TexelGrid::liquids_under`].
    ///
    /// # Returns
    ///
    /// The index of the cell in `TileCollision::liquids`, `None` for a slot outside the list.
    pub(crate) fn liquid_cell(&self, slot: usize) -> Option<usize> {
        self.liquid.get(slot).map(|triangle| triangle.cell)
    }

    /// Whether the terrain cell under a texel is a hole.
    ///
    /// # Arguments
    ///
    /// * `row` - Texel row.
    /// * `col` - Texel column.
    ///
    /// # Returns
    ///
    /// `true` when the hole bit of the cell is set.
    fn is_hole(&self, row: u16, col: u16) -> bool {
        let cell_row = usize::from(row) / TEXELS_PER_CELL;
        let cell_col = usize::from(col) / TEXELS_PER_CELL;
        self.holes
            .get(cell_row * CELLS_PER_SIDE + cell_col)
            .copied()
            .unwrap_or(false)
    }

    /// The reference height of a texel: the terrain under its centre or the highest liquid surface over it.
    ///
    /// # Arguments
    ///
    /// * `row` - Texel row, north to south, `0..512`.
    /// * `col` - Texel column, west to east, `0..512`.
    ///
    /// # Returns
    ///
    /// The centre `(x, y)` in frame F and `max(ht, hs)`; `None` when the texel has no terrain and no liquid, and for
    /// a texel outside the raster (centre NaN).
    #[must_use]
    pub fn reference(&self, row: u16, col: u16) -> ((f32, f32), Option<f32>) {
        let is_inside = usize::from(row) < RASTER_SIDE && usize::from(col) < RASTER_SIDE;
        if !is_inside {
            return ((f32::NAN, f32::NAN), None);
        }
        let centre = self.centre(row, col);
        let (x, y) = (f64::from(centre.0), f64::from(centre.1));
        let terrain = self.terrain_under(x, y).map(|(_, height)| height);
        let liquid = self
            .liquids_under(x, y)
            .into_iter()
            .map(|(_, height)| height)
            .reduce(f32::max);
        let reference = match (terrain, liquid) {
            (Some(low), Some(high)) => Some(low.max(high)),
            (low, high) => low.or(high),
        };
        (centre, reference)
    }

    /// The class of a texel where the probe finds no polygon.
    ///
    /// # Arguments
    ///
    /// * `row` - Texel row, `0..512`.
    /// * `col` - Texel column, `0..512`.
    ///
    /// # Returns
    ///
    /// 17 for a hole cell, 0 when no terrain lies under the centre, 16 when that terrain is above the maximum
    /// slope, else 18.
    #[must_use]
    pub fn fallback_class(&self, row: u16, col: u16) -> u8 {
        let is_inside = usize::from(row) < RASTER_SIDE && usize::from(col) < RASTER_SIDE;
        if !is_inside {
            return CLASS_VOID;
        }
        if self.is_hole(row, col) {
            return CLASS_HOLE;
        }
        let (x, y) = self.centre(row, col);
        let Some((id, _)) = self.terrain_under(f64::from(x), f64::from(y)) else {
            return CLASS_VOID;
        };
        let corners = self.triangle_corners(id);
        let is_walkable = corners.is_some_and(|corners| {
            let points = corners.map(|corner| WorldPoint {
                x: corner[0],
                y: corner[1],
                z: corner[2],
            });
            classify_slope(&points, &self.settings).is_some()
        });
        if is_walkable {
            CLASS_OBSTRUCTED
        } else {
            CLASS_TOO_STEEP
        }
    }

    /// The corners of a C1 triangle.
    ///
    /// # Arguments
    ///
    /// * `id` - The C1 triangle id.
    ///
    /// # Returns
    ///
    /// The corners, `None` for an id or vertex index outside its list.
    fn triangle_corners(&self, id: u32) -> Option<[[f32; 3]; 3]> {
        let triangle = self.tc.triangles.get(usize::try_from(id).ok()?)?;
        let mut corners = [[0.0f32; 3]; 3];
        for (slot, vertex) in corners.iter_mut().zip(triangle) {
            *slot = *self.tc.vertices.get(usize::try_from(*vertex).ok()?)?;
        }
        Some(corners)
    }
}

/// The horizontal box of a triangle.
///
/// # Arguments
///
/// * `corners` - The triangle corners.
///
/// # Returns
///
/// `[min x, min y, max x, max y]`.
fn box_of(corners: &[[f32; 3]; 3]) -> [f32; 4] {
    let fold = |axis: usize, pick: fn(f32, f32) -> f32| {
        corners
            .iter()
            .map(|corner| corner[axis])
            .reduce(pick)
            .unwrap_or(0.0)
    };
    [
        fold(0, f32::min),
        fold(1, f32::min),
        fold(0, f32::max),
        fold(1, f32::max),
    ]
}

/// The hole cells of an ADT as one flag per cell.
///
/// # Arguments
///
/// * `tc` - The gather.
/// * `adt` - The ADT.
///
/// # Returns
///
/// 128 by 128 flags, row-major, rows running south.
fn hole_cells(tc: &TileCollision, adt: navmesh::AdtKey) -> Vec<bool> {
    let tile = AdtCoord {
        x: adt.ax,
        y: adt.ay,
    };
    let mut holes = vec![false; CELLS_PER_SIDE * CELLS_PER_SIDE];
    for chunk in tc.hole_chunks.iter().filter(|chunk| chunk.tile == tile) {
        let chunk_row = usize::from(chunk.chunk / 16) * 8;
        let chunk_col = usize::from(chunk.chunk % 16) * 8;
        for bit in 0..64usize {
            let is_set = (chunk.hole_cells >> bit) & 1 == 1;
            if is_set {
                let at = (chunk_row + bit / 8) * CELLS_PER_SIDE + chunk_col + bit % 8;
                holes[at] = true;
            }
        }
    }
    holes
}

/// The raster classes of an ADT and the reference height of each texel.
#[derive(Debug)]
pub(crate) struct RasterBuild {
    /// One class per texel, row-major.
    pub(crate) classes: Vec<u8>,
    /// The reference height of each texel, `None` without terrain and liquid.
    pub(crate) references: Vec<Option<f32>>,
}

/// Builds the raster classes: the polygon the probe finds at the reference height, else the fallback class.
///
/// # Arguments
///
/// * `grid` - The C1 side of the texel rule.
/// * `probe` - The probe of the baked ADT; `None` for an empty ADT.
/// * `climb_yd` - The climb of the agent in yards.
///
/// # Returns
///
/// The classes and the references.
pub(crate) fn build_raster(
    grid: &TexelGrid<'_>,
    probe: Option<&AdtProbe>,
    climb_yd: f32,
) -> RasterBuild {
    let mut classes = Vec::with_capacity(RASTER_TEXELS);
    let mut references = Vec::with_capacity(RASTER_TEXELS);
    for row in 0..RASTER_SIDE {
        for col in 0..RASTER_SIDE {
            let row = u16::try_from(row).unwrap_or(0);
            let col = u16::try_from(col).unwrap_or(0);
            let ((x, y), reference) = grid.reference(row, col);
            let polygon = reference
                .zip(probe)
                .and_then(|(height, probe)| probe.surface_at(x, y, height, 0.5, climb_yd + 0.5));
            let class = match polygon {
                Some(hit) => hit.area as u8,
                None => grid.fallback_class(row, col),
            };
            classes.push(class);
            references.push(reference);
        }
    }
    RasterBuild {
        classes,
        references,
    }
}

/// Whether a class may appear in a raster.
///
/// # Arguments
///
/// * `class` - The class byte.
///
/// # Returns
///
/// `true` for 0, the area ids 1 to 8 and 16 to 18.
pub(crate) fn is_known_class(class: u8) -> bool {
    class <= 8 || (16..=18).contains(&class)
}

/// Encodes classes as runs `(u16 length, u8 class, u8 0)`; a longer run is split at 65,535.
///
/// # Arguments
///
/// * `classes` - The classes, row-major.
///
/// # Returns
///
/// The run records.
pub(crate) fn encode_runs(classes: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while at < classes.len() {
        let class = classes[at];
        let mut length = 1usize;
        while at + length < classes.len() && classes[at + length] == class && length < MAX_RUN {
            length += 1;
        }
        let stored = u16::try_from(length).unwrap_or(u16::MAX);
        out.extend_from_slice(&stored.to_le_bytes());
        out.push(class);
        out.push(0);
        at += length;
    }
    out
}

/// Decodes run records into classes.
///
/// # Arguments
///
/// * `section` - The raster section.
///
/// # Returns
///
/// The 262,144 classes.
///
/// # Errors
///
/// `WalkError::BadLayout` for a section that is not whole records, a zero run, a reserved class or runs that do not
/// sum to 262,144.
pub(crate) fn decode_runs(section: &[u8]) -> Result<Vec<u8>, WalkError> {
    if section.len() % 4 != 0 {
        return Err(WalkError::BadLayout("the raster section is not whole runs"));
    }
    let mut classes = Vec::with_capacity(RASTER_TEXELS);
    for record in section.chunks_exact(4) {
        let length = usize::from(u16::from_le_bytes([record[0], record[1]]));
        if length == 0 {
            return Err(WalkError::BadLayout("a raster run has length zero"));
        }
        if !is_known_class(record[2]) {
            return Err(WalkError::BadLayout("a raster run has a reserved class"));
        }
        if classes.len() + length > RASTER_TEXELS {
            return Err(WalkError::BadLayout("the raster runs pass 262144 texels"));
        }
        classes.resize(classes.len() + length, record[2]);
    }
    if classes.len() != RASTER_TEXELS {
        return Err(WalkError::BadLayout(
            "the raster runs do not fill the raster",
        ));
    }
    Ok(classes)
}

/// Whether a stored area id is a liquid area.
///
/// # Arguments
///
/// * `area` - The area.
///
/// # Returns
///
/// `true` for `Fatigue`, `DeepWater` and `ShallowWater`.
pub(crate) fn is_water(area: SurfaceArea) -> bool {
    matches!(
        area,
        SurfaceArea::Fatigue | SurfaceArea::DeepWater | SurfaceArea::ShallowWater
    )
}
