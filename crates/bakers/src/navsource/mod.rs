//! The navmesh collision source: one collision gather (C1) plus the links of the map, as the input of the bake.
//!
//! [`NavSource`] implements [`navmesh::CollisionSource`]. For each bordered box it pushes, in this order, the solid
//! triangles of the gather in ascending C1 id with the slope classified by the library, then the liquid surface
//! triangles with their area forced; and it pushes the area paints in `PAINT_ORDER`. The rules sit in one place:
//! [`NavSource::input_items`] builds exactly the items the trait methods push, so a dump of the bake input shows what
//! the bake received.
//!
//! The source reads no files and keeps no state besides its bins. Modules:
//! - `bins`: the XY bins of the triangles and liquid cells;
//! - `indoor`: the [`navmesh::IndoorSource`] implementation over C1 WMO interior groups;
//! - `liquid`: the surface triangles and paints of a liquid cell;
//! - `paint`: paint ids, the impassable chunk paint and the ordering of paints.

pub(crate) mod bins;
mod indoor;
mod liquid;
mod paint;
#[cfg(test)]
pub(crate) mod testkit;
#[cfg(test)]
mod tests;

use navmesh::{
    AdtKey, BakeBox, CollisionSource, IndoorSource, NavError, NavSettings, OffMeshLink, PaintOut,
    SurfaceArea, TriangleOut, WorldPoint,
};
use wowread::world_frame::{AdtCoord, HorizontalBox};

use crate::collision::TileCollision;

use bins::{AabbGrid, TriangleBins};
use paint::{PaintsByKind, impassable_spec};

/// Converts the tile coordinate of a gather to the key of the navmesh crate.
///
/// # Arguments
///
/// * `tile` - The ADT coordinate.
///
/// # Returns
///
/// The key with the same column and row.
pub(crate) fn adt_key(tile: AdtCoord) -> AdtKey {
    AdtKey {
        ax: tile.x,
        ay: tile.y,
    }
}

/// Converts a box of the gather to the box of the navmesh crate.
///
/// # Arguments
///
/// * `bounds` - The horizontal box.
///
/// # Returns
///
/// The box with the same four edges.
pub(crate) fn bake_box(bounds: &HorizontalBox) -> BakeBox {
    BakeBox {
        min_x: bounds.min_x,
        min_y: bounds.min_y,
        max_x: bounds.max_x,
        max_y: bounds.max_y,
    }
}

/// Where an input triangle comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputSource {
    /// A triangle of the gather, by its C1 triangle id.
    Collision(u32),
    /// A surface triangle of a liquid cell, by its index in `TileCollision::liquids`.
    Liquid(u32),
}

/// A triangle that the source pushes into the bake.
#[derive(Clone, Debug, PartialEq)]
pub struct InputTriangle {
    /// The id pushed to the sink: the C1 triangle id, or `(1 << 40) | (cell index * 2 + half)` for a liquid surface.
    pub id: u64,
    /// The corners in frame F.
    pub v: [WorldPoint; 3],
    /// The forced area, `None` when the library classifies the slope.
    pub forced: Option<SurfaceArea>,
    /// Where the triangle comes from.
    pub source: InputSource,
}

/// A paint that the source pushes into the bake.
#[derive(Clone, Debug, PartialEq)]
pub struct InputPaint {
    /// The id pushed to the sink: `(kind << 40) | index`, with `kind` the position of the area in `PAINT_ORDER`.
    pub id: u64,
    /// The outline `(x, y)` in frame F.
    pub outline: Vec<(f32, f32)>,
    /// Lowest span top that takes the area.
    pub z_min: f32,
    /// Highest span top that takes the area.
    pub z_max: f32,
    /// The painted area.
    pub area: SurfaceArea,
}

/// Everything the source pushes into the bake for one box.
#[derive(Clone, Debug, PartialEq)]
pub struct NavInputItems {
    /// The triangles in push order: solids, then liquid surfaces.
    pub triangles: Vec<InputTriangle>,
    /// The paints in push order.
    pub paints: Vec<InputPaint>,
}

/// The navmesh collision source of one ADT gather (C1) plus the links of the map.
#[derive(Debug)]
pub struct NavSource<'a> {
    /// The gather.
    tc: &'a TileCollision,
    /// The off-mesh links of the map.
    links: &'a [OffMeshLink],
    /// The bake settings.
    settings: NavSettings,
    /// The solid triangles in bins.
    triangle_bins: TriangleBins<'a>,
    /// The liquid cells in bins; the item id is the index in `TileCollision::liquids`.
    liquid_bins: AabbGrid,
    /// Whether each liquid cell lies over a terrain hole.
    over_hole: Vec<bool>,
}

/// Lists everything that breaks the invariants of C1 in a gather.
///
/// # Arguments
///
/// * `tc` - The gather.
///
/// # Returns
///
/// One message per kind of problem; empty when the gather is sound.
fn collision_problems(tc: &TileCollision) -> Vec<String> {
    let mut problems = Vec::new();
    if tc.sources.len() != tc.triangles.len() {
        problems.push(format!(
            "{} sources for {} triangles",
            tc.sources.len(),
            tc.triangles.len()
        ));
    }
    let vertex_count = tc.vertices.len();
    let out_of_range = tc
        .triangles
        .iter()
        .filter(|triangle| {
            triangle
                .iter()
                .any(|vertex| usize::try_from(*vertex).map_or(true, |at| at >= vertex_count))
        })
        .count();
    if out_of_range > 0 {
        problems.push(format!(
            "{out_of_range} triangles index a vertex outside the {vertex_count} vertices"
        ));
    }
    let bad_vertices = tc
        .vertices
        .iter()
        .filter(|vertex| vertex.iter().any(|value| !value.is_finite()))
        .count();
    if bad_vertices > 0 {
        problems.push(format!("{bad_vertices} vertices are not finite"));
    }
    let bad_cells = tc
        .liquids
        .iter()
        .filter(|cell| {
            let outline = cell.outline.iter().flatten();
            let heights = cell.surface_z.iter().chain(&cell.floor_z);
            !outline.chain(heights).all(|value| value.is_finite())
        })
        .count();
    if bad_cells > 0 {
        problems.push(format!("{bad_cells} liquid cells are not finite"));
    }
    problems
}

/// Whether two boxes touch, edges included.
///
/// # Arguments
///
/// * `a` - The first box.
/// * `b` - The second box.
///
/// # Returns
///
/// `true` when the boxes share at least a point.
fn touches(a: &BakeBox, b: &BakeBox) -> bool {
    a.min_x <= b.max_x && a.max_x >= b.min_x && a.min_y <= b.max_y && a.max_y >= b.min_y
}

/// The horizontal box of a liquid cell outline.
///
/// # Arguments
///
/// * `outline` - The four corners of the cell as `[x, y]`.
///
/// # Returns
///
/// `[min x, min y, max x, max y]`.
fn cell_box(outline: &[[f32; 2]; 4]) -> [f32; 4] {
    let fold = |axis: usize, pick: fn(f32, f32) -> f32| {
        outline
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

/// The liquid surface triangles of every liquid cell of a gather: the triangles the bake receives, in cell order.
///
/// # Arguments
///
/// * `tc` - The gather.
/// * `settings` - The bake settings; the liquid depths come from them.
///
/// # Returns
///
/// Two triangles on the `(0, 2)` diagonal for each cell that has a surface, each with its forced area and
/// `InputSource::Liquid(cell index)`.
///
/// # Errors
///
/// `NavError::Input` listing every broken invariant of C1, as [`NavSource::new`] does.
pub(crate) fn liquid_triangles(
    tc: &TileCollision,
    settings: &NavSettings,
) -> Result<Vec<InputTriangle>, NavError> {
    let problems = collision_problems(tc);
    if !problems.is_empty() {
        return Err(NavError::Input(problems.join("; ")));
    }
    let mut triangles = Vec::new();
    for (slot, cell) in tc.liquids.iter().enumerate() {
        let index = u32::try_from(slot)
            .map_err(|_| NavError::Input("too many liquid cells".to_string()))?;
        let is_over_hole = liquid::is_over_hole(cell, &tc.hole_chunks);
        triangles.extend(liquid::surface_triangles(
            cell,
            index,
            is_over_hole,
            settings,
        ));
    }
    Ok(triangles)
}

impl<'a> NavSource<'a> {
    /// Builds bins over `tc` (horizontal grid of `UNIT_YD` cells) for the lookup of the triangles and liquid cells
    /// that touch a box.
    ///
    /// # Arguments
    ///
    /// * `tc` - The collision gather of one ADT and its halo.
    /// * `links` - The off-mesh links of the whole map; each sub-tile bakes the ones whose end `a` lies in it.
    /// * `settings` - The bake settings; the climb, the cell height and the liquid depths come from them.
    ///
    /// # Returns
    ///
    /// The source.
    ///
    /// # Errors
    ///
    /// `NavError::Input` listing every broken invariant of C1: a source count that differs from the triangle count,
    /// a vertex index out of range, a non-finite vertex or liquid value, or a request box that cannot be binned.
    pub fn new(
        tc: &'a TileCollision,
        links: &'a [OffMeshLink],
        settings: &NavSettings,
    ) -> Result<Self, NavError> {
        let problems = collision_problems(tc);
        if !problems.is_empty() {
            return Err(NavError::Input(problems.join("; ")));
        }
        let triangle_bins = TriangleBins::new(tc)?;
        let boxes = tc
            .liquids
            .iter()
            .map(|cell| cell_box(&cell.outline))
            .collect();
        let liquid_bins = AabbGrid::new(&bake_box(&tc.bounds), boxes)?;
        let over_hole = tc
            .liquids
            .iter()
            .map(|cell| liquid::is_over_hole(cell, &tc.hole_chunks))
            .collect();
        Ok(Self {
            tc,
            links,
            settings: *settings,
            triangle_bins,
            liquid_bins,
            over_hole,
        })
    }

    /// The ADT the gather was made for.
    ///
    /// # Returns
    ///
    /// The key of the request tile.
    #[must_use]
    pub fn adt(&self) -> AdtKey {
        adt_key(self.tc.tile)
    }

    /// `Some(self)` exactly when the settings this source was built with have `indoor_bits`.
    ///
    /// # Returns
    ///
    /// `Some(self)` when `settings.indoor_bits` is `true`, else `None`.
    #[must_use]
    pub fn indoor(&self) -> Option<&dyn IndoorSource> {
        self.settings
            .indoor_bits
            .then_some(self as &dyn IndoorSource)
    }

    /// The exact triangles and paints that the [`CollisionSource`] methods push for `bounds`.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The bordered box of a sub-tile, or any box.
    ///
    /// # Returns
    ///
    /// The triangles in push order (solids by ascending C1 id, then liquid surfaces) and the paints in
    /// `PAINT_ORDER`, with the ids the sinks receive. Paints with an empty band are left out.
    ///
    /// # Errors
    ///
    /// `NavError::Input` when a paint list cannot be put in ascending id order, which a valid gather never causes.
    pub fn input_items(&self, bounds: &BakeBox) -> Result<NavInputItems, NavError> {
        let triangles = self.triangle_items(bounds);
        let paints = self.paint_items(bounds)?;
        Ok(NavInputItems { triangles, paints })
    }

    /// The solid triangles and then the liquid surface triangles that touch `bounds`.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The box to gather for.
    ///
    /// # Returns
    ///
    /// The triangles in strictly ascending id order.
    fn triangle_items(&self, bounds: &BakeBox) -> Vec<InputTriangle> {
        let mut items = Vec::new();
        for id in self.triangle_bins.in_box(bounds) {
            let slot = usize::try_from(id).unwrap_or(usize::MAX);
            let triangle = self.tc.triangles.get(slot);
            let Some(triangle) = triangle else {
                continue;
            };
            let corner = |vertex: u32| {
                let position = usize::try_from(vertex)
                    .ok()
                    .and_then(|at| self.tc.vertices.get(at))
                    .copied()
                    .unwrap_or([0.0; 3]);
                WorldPoint {
                    x: position[0],
                    y: position[1],
                    z: position[2],
                }
            };
            items.push(InputTriangle {
                id: u64::from(id),
                v: triangle.map(corner),
                forced: None,
                source: InputSource::Collision(id),
            });
        }
        for index in self.liquid_bins.query(bounds) {
            let slot = usize::try_from(index).unwrap_or(usize::MAX);
            if let Some(cell) = self.tc.liquids.get(slot) {
                let is_over_hole = self.over_hole.get(slot).copied().unwrap_or(false);
                items.extend(liquid::surface_triangles(
                    cell,
                    index,
                    is_over_hole,
                    &self.settings,
                ));
            }
        }
        items
    }

    /// The paints of the liquid cells and impassable chunks that touch `bounds`, in `PAINT_ORDER`.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The box to gather for.
    ///
    /// # Returns
    ///
    /// The paints in strictly ascending id order.
    ///
    /// # Errors
    ///
    /// `NavError::Input` when a paint list was not filled in ascending index order.
    fn paint_items(&self, bounds: &BakeBox) -> Result<Vec<InputPaint>, NavError> {
        let climb_yd = f32::from(self.settings.climb_cells) * self.settings.cell_height_yd;
        let mut by_kind = PaintsByKind::default();
        for index in self.liquid_bins.query(bounds) {
            let slot = usize::try_from(index).unwrap_or(usize::MAX);
            if let Some(cell) = self.tc.liquids.get(slot) {
                let is_over_hole = self.over_hole.get(slot).copied().unwrap_or(false);
                for spec in liquid::cell_paints(cell, is_over_hole, &self.settings) {
                    by_kind.add(index, spec);
                }
            }
        }
        for (slot, chunk) in self.tc.impassable_chunks.iter().enumerate() {
            let is_touching = touches(&bake_box(&chunk.bounds), bounds);
            if !is_touching {
                continue;
            }
            let index = u32::try_from(slot)
                .map_err(|_| NavError::Input("too many impassable chunks".to_string()))?;
            by_kind.add(
                index,
                impassable_spec(chunk, climb_yd, self.settings.cell_height_yd),
            );
        }
        let ordered = by_kind.into_ordered()?;
        let items = ordered
            .into_iter()
            .map(|(id, spec)| InputPaint {
                id,
                outline: spec.outline,
                z_min: spec.z_min,
                z_max: spec.z_max,
                area: spec.area,
            })
            .collect();
        Ok(items)
    }
}

impl CollisionSource for NavSource<'_> {
    /// Pushes the solid triangles and then the liquid surface triangles that touch `bounds`.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The bordered box of the sub-tile.
    /// * `out` - The sink.
    ///
    /// # Returns
    ///
    /// `()` once every triangle of the box is pushed.
    ///
    /// # Errors
    ///
    /// The errors of the sink: `NavError::Input` for a rule the triangle breaks and `NavError::MemoryCap` when the
    /// sink is full.
    fn triangles(&self, bounds: &BakeBox, out: &mut TriangleOut) -> Result<(), NavError> {
        for item in self.triangle_items(bounds) {
            out.push(item.id, item.v, item.forced)?;
        }
        Ok(())
    }

    /// Pushes the area paints that touch `bounds`, in `PAINT_ORDER`.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The bordered box of the sub-tile.
    /// * `out` - The sink.
    ///
    /// # Returns
    ///
    /// `()` once every paint of the box is pushed.
    ///
    /// # Errors
    ///
    /// The errors of the sink: `NavError::Input` for a rule the paint breaks and `NavError::MemoryCap` when the sink
    /// is full.
    fn paints(&self, bounds: &BakeBox, out: &mut PaintOut) -> Result<(), NavError> {
        for item in self.paint_items(bounds)? {
            out.push(item.id, &item.outline, item.z_min, item.z_max, item.area)?;
        }
        Ok(())
    }

    /// Pushes the links whose end `a` lies in `core`, half-open.
    ///
    /// # Arguments
    ///
    /// * `core` - The core box of the sub-tile.
    /// * `out` - Receives the links.
    ///
    /// # Returns
    ///
    /// `()` once the links are pushed.
    ///
    /// # Errors
    ///
    /// None; the signature allows an error of the source.
    fn links(&self, core: &BakeBox, out: &mut Vec<OffMeshLink>) -> Result<(), NavError> {
        for link in self.links {
            let (x, y) = (f64::from(link.a.x), f64::from(link.a.y));
            let is_inside = x >= core.min_x && x < core.max_x && y >= core.min_y && y < core.max_y;
            if is_inside {
                out.push(link.clone());
            }
        }
        Ok(())
    }

    /// The lowest and highest height of the triangles and paint bands that touch `bounds`.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The box.
    ///
    /// # Returns
    ///
    /// `None` when nothing touches the box.
    ///
    /// # Errors
    ///
    /// The errors of [`NavSource::input_items`].
    fn z_range(&self, bounds: &BakeBox) -> Result<Option<(f32, f32)>, NavError> {
        let items = self.input_items(bounds)?;
        let mut heights: Vec<f32> = Vec::new();
        for triangle in &items.triangles {
            heights.extend(triangle.v.iter().map(|corner| corner.z));
        }
        for paint in &items.paints {
            heights.push(paint.z_min);
            heights.push(paint.z_max);
        }
        let low = heights.iter().copied().reduce(f32::min);
        let high = heights.iter().copied().reduce(f32::max);
        Ok(low.zip(high))
    }
}
