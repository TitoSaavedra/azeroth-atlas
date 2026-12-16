//! Area paints: the ids that order them, the paint of an impassable chunk and the assembly of every paint of a box.

use navmesh::{NavError, PAINT_ORDER, SurfaceArea};
use wowread::world_frame::HorizontalBox;

use crate::collision::{ImpassableChunk, narrow_f32};

/// Bit position of the paint kind inside a paint id.
const KIND_SHIFT: u32 = 40;

/// One paint before it gets its id: the outline, the band of span tops that take the area, and the area.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PaintSpec {
    /// The painted area.
    pub(crate) area: SurfaceArea,
    /// Outline `(x, y)` in frame F.
    pub(crate) outline: Vec<(f32, f32)>,
    /// Lowest span top that takes the area.
    pub(crate) z_min: f32,
    /// Highest span top that takes the area.
    pub(crate) z_max: f32,
}

impl PaintSpec {
    /// Whether the band holds at least one height; a paint with an empty band is never pushed.
    ///
    /// # Returns
    ///
    /// `true` when `z_min <= z_max`.
    pub(crate) fn has_band(&self) -> bool {
        self.z_min <= self.z_max
    }
}

/// The position of `area` in `PAINT_ORDER`, the kind of its paints.
///
/// # Arguments
///
/// * `area` - The painted area.
///
/// # Returns
///
/// The kind, or `None` for an area that is never painted.
pub(crate) fn kind_of(area: SurfaceArea) -> Option<usize> {
    PAINT_ORDER.iter().position(|ordered| *ordered == area)
}

/// The id of a paint: `(kind << 40) | index`, so every paint of a kind follows every paint of an earlier kind.
///
/// # Arguments
///
/// * `kind` - The position of the area in `PAINT_ORDER`.
/// * `index` - The C1 index of the liquid cell or impassable chunk.
///
/// # Returns
///
/// The id.
pub(crate) fn paint_id(kind: usize, index: u32) -> u64 {
    // `PAINT_ORDER` has five entries, so the kind always fits.
    let kind = u64::try_from(kind).unwrap_or(0);
    (kind << KIND_SHIFT) | u64::from(index)
}

/// The paint of an impassable chunk: its box, from `climb` below its lowest terrain to one cell above its highest.
///
/// # Arguments
///
/// * `chunk` - The chunk.
/// * `climb_yd` - The climb of the agent in yards.
/// * `cell_height_yd` - The height of one cell in yards.
///
/// # Returns
///
/// The paint of area `Impassable`.
pub(crate) fn impassable_spec(
    chunk: &ImpassableChunk,
    climb_yd: f32,
    cell_height_yd: f32,
) -> PaintSpec {
    let bounds: &HorizontalBox = &chunk.bounds;
    let (north, south) = (narrow_f32(bounds.max_x), narrow_f32(bounds.min_x));
    let (west, east) = (narrow_f32(bounds.max_y), narrow_f32(bounds.min_y));
    PaintSpec {
        area: SurfaceArea::Impassable,
        outline: vec![(north, west), (north, east), (south, east), (south, west)],
        z_min: chunk.min_z - climb_yd,
        z_max: chunk.max_z + cell_height_yd,
    }
}

/// Paints grouped by kind, in the order the sinks need them.
#[derive(Debug, Default)]
pub(crate) struct PaintsByKind {
    /// One list per entry of `PAINT_ORDER`; each list ascends by index.
    lists: [Vec<(u32, PaintSpec)>; 5],
}

impl PaintsByKind {
    /// Adds a paint of the cell or chunk `index`. A paint with an empty band is dropped.
    ///
    /// # Arguments
    ///
    /// * `index` - The C1 index of the liquid cell or impassable chunk. Calls for one kind must come in ascending
    ///   index order.
    /// * `spec` - The paint.
    pub(crate) fn add(&mut self, index: u32, spec: PaintSpec) {
        if !spec.has_band() {
            return;
        }
        if let Some(kind) = kind_of(spec.area) {
            self.lists[kind].push((index, spec));
        }
    }

    /// Lists the paints in `PAINT_ORDER`, each with its id.
    ///
    /// # Returns
    ///
    /// `(id, spec)` pairs with strictly ascending ids.
    ///
    /// # Errors
    ///
    /// `NavError::Input` when a list was not filled in ascending index order.
    pub(crate) fn into_ordered(self) -> Result<Vec<(u64, PaintSpec)>, NavError> {
        let mut ordered: Vec<(u64, PaintSpec)> = Vec::new();
        for (kind, list) in self.lists.into_iter().enumerate() {
            for (index, spec) in list {
                let id = paint_id(kind, index);
                let is_ascending = ordered.last().is_none_or(|last| id > last.0);
                if !is_ascending {
                    return Err(NavError::Input(
                        "paint indices of one kind must ascend".to_string(),
                    ));
                }
                ordered.push((id, spec));
            }
        }
        Ok(ordered)
    }
}
