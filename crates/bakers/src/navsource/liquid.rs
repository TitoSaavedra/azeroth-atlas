//! The rules that turn one liquid cell into surface triangles and area paints.

use navmesh::{NavSettings, SurfaceArea, WorldPoint};

use crate::collision::{HoleChunk, LiquidCell, LiquidClass, LiquidSource};

use super::paint::PaintSpec;
use super::{InputSource, InputTriangle};

/// Bit position of the liquid mark inside a triangle id.
const LIQUID_ID_BIT: u32 = 40;

/// The depths of one liquid cell, from its four corners.
#[derive(Debug, Clone, Copy)]
struct CellDepths {
    /// Lowest surface height.
    surface_min: f32,
    /// Highest surface height.
    surface_max: f32,
    /// Lowest floor height.
    floor_min: f32,
    /// Largest depth, `surface - floor`, over the corners.
    depth_max: f32,
    /// Whether the depth is zero or negative at every corner.
    is_dry: bool,
}

impl CellDepths {
    /// Reads the depths of a cell.
    ///
    /// # Arguments
    ///
    /// * `cell` - The liquid cell.
    ///
    /// # Returns
    ///
    /// The lowest and highest surface and floor, the largest depth over the four corners and whether the cell is dry.
    fn of(cell: &LiquidCell) -> Self {
        let depths = cell.surface_z.iter().zip(&cell.floor_z).map(|(s, f)| s - f);
        let fold = |values: &[f32], pick: fn(f32, f32) -> f32| {
            values.iter().copied().reduce(pick).unwrap_or(0.0)
        };
        let depth_list: Vec<f32> = depths.collect();
        let depth_max = fold(&depth_list, f32::max);
        Self {
            surface_min: fold(&cell.surface_z, f32::min),
            surface_max: fold(&cell.surface_z, f32::max),
            floor_min: fold(&cell.floor_z, f32::min),
            depth_max,
            is_dry: depth_list.iter().all(|depth| *depth <= 0.0),
        }
    }
}

/// Whether the liquid cell lies over a terrain hole: an ADT cell whose hole bit is set in the hole chunks.
///
/// # Arguments
///
/// * `cell` - The liquid cell.
/// * `holes` - The hole chunks of the gather.
///
/// # Returns
///
/// True for an ADT cell whose chunk lists its own cell as a hole; a WMO cell is never over a hole.
pub(crate) fn is_over_hole(cell: &LiquidCell, holes: &[HoleChunk]) -> bool {
    let LiquidSource::Adt {
        tile,
        chunk,
        cell: slot,
        ..
    } = cell.source
    else {
        return false;
    };
    let bit = 1u64.checked_shl(u32::from(slot)).unwrap_or(0);
    holes
        .iter()
        .any(|hole| hole.tile == tile && hole.chunk == chunk && hole.hole_cells & bit != 0)
}

/// The surface triangles of a liquid cell.
///
/// # Arguments
///
/// * `cell` - The liquid cell.
/// * `index` - The C1 index of the cell in `TileCollision::liquids`.
/// * `is_over_hole` - Whether the cell lies over a terrain hole.
/// * `settings` - The bake settings; the depth thresholds come from them.
///
/// # Returns
///
/// Nothing for a harmless cell that is dry or too shallow to float on, a damaging liquid, and otherwise two
/// triangles on the `(0, 2)` diagonal at the corner surface heights with their normals facing `+z`. The area is
/// `Fatigue` for a draining cell, else `DeepWater` for a deep cell or a cell over a hole, else `ShallowWater`.
pub(crate) fn surface_triangles(
    cell: &LiquidCell,
    index: u32,
    is_over_hole: bool,
    settings: &NavSettings,
) -> Vec<InputTriangle> {
    if cell.class != LiquidClass::Water {
        return Vec::new();
    }
    let depths = CellDepths::of(cell);
    if depths.is_dry && !is_over_hole {
        return Vec::new();
    }
    let has_surface = depths.depth_max >= settings.surface_min_depth_yd || is_over_hole;
    if !has_surface {
        return Vec::new();
    }
    let area = if cell.fatigue {
        SurfaceArea::Fatigue
    } else if depths.depth_max >= settings.deep_from_depth_yd || is_over_hole {
        SurfaceArea::DeepWater
    } else {
        SurfaceArea::ShallowWater
    };
    let corner = |at: usize| WorldPoint {
        x: cell.outline[at][0],
        y: cell.outline[at][1],
        z: cell.surface_z[at],
    };
    let mut triangles = Vec::with_capacity(2);
    for (half, picks) in [[0usize, 1, 2], [0, 2, 3]].into_iter().enumerate() {
        let mut v = picks.map(corner);
        let twice_area = (f64::from(v[1].x) - f64::from(v[0].x))
            * (f64::from(v[2].y) - f64::from(v[0].y))
            - (f64::from(v[1].y) - f64::from(v[0].y)) * (f64::from(v[2].x) - f64::from(v[0].x));
        if twice_area < 0.0 {
            v.swap(1, 2);
        }
        let slot = u64::from(index) * 2 + u64::try_from(half).unwrap_or(0);
        triangles.push(InputTriangle {
            id: (1u64 << LIQUID_ID_BIT) | slot,
            v,
            forced: Some(area),
            source: InputSource::Liquid(index),
        });
    }
    triangles
}

/// The paints of a liquid cell, in `PAINT_ORDER`.
///
/// # Arguments
///
/// * `cell` - The liquid cell.
/// * `is_over_hole` - Whether the cell lies over a terrain hole.
/// * `settings` - The bake settings; the depth thresholds, the climb and the cell height come from them.
///
/// # Returns
///
/// A damaging liquid paints `Hazard` between its lowest floor less one climb and its highest surface plus one cell.
/// A harmless cell that is dry paints nothing. A harmless cell with no surface paints `ShallowWater` over that same
/// band. A harmless cell with a surface paints `DeepWater` from the same floor to the lowest surface less the deep
/// depth, and a draining cell also paints `Fatigue` over the `Hazard` band. Paints with an empty band are left to
/// the caller to drop.
pub(crate) fn cell_paints(
    cell: &LiquidCell,
    is_over_hole: bool,
    settings: &NavSettings,
) -> Vec<PaintSpec> {
    let depths = CellDepths::of(cell);
    let outline: Vec<(f32, f32)> = cell
        .outline
        .iter()
        .map(|corner| (corner[0], corner[1]))
        .collect();
    let climb_yd = f32::from(settings.climb_cells) * settings.cell_height_yd;
    let low = depths.floor_min - climb_yd;
    let high = depths.surface_max + settings.cell_height_yd;
    let paint = |area: SurfaceArea, z_min: f32, z_max: f32| PaintSpec {
        area,
        outline: outline.clone(),
        z_min,
        z_max,
    };
    if cell.class == LiquidClass::Hazard {
        return vec![paint(SurfaceArea::Hazard, low, high)];
    }
    if depths.is_dry && !is_over_hole {
        return Vec::new();
    }
    let mut paints = Vec::new();
    let has_surface = depths.depth_max >= settings.surface_min_depth_yd || is_over_hole;
    if has_surface {
        let deep_top = depths.surface_min - settings.deep_from_depth_yd;
        paints.push(paint(SurfaceArea::DeepWater, low, deep_top));
    } else {
        paints.push(paint(SurfaceArea::ShallowWater, low, high));
    }
    if cell.fatigue {
        paints.push(paint(SurfaceArea::Fatigue, low, high));
    }
    paints
}
