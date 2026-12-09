//! World layout: every continent's ADTs on one shared plane of 128 x 128 ADTs.
//!
//! The client gives each continent its own 64 x 64 ADT grid. The layout table below is the project's own: it places
//! each map's ADT `(x, y)` on world cell `(x + world_x, y + world_y)`. [`validate_layout`] refuses any table whose
//! footprints overlap or leave the grid, so an import fails instead of drawing one continent over another.
//! Footprints are the ADT bounds of each map in client build 1.60.1.71139.

use crate::error::EncodeError;

/// Side of the shared world grid, in ADTs.
pub const WORLD_SIZE_ADT: i32 = 128;

/// Inclusive ADT bounds of one map, in the map's own numbering.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Footprint {
    /// Smallest ADT column.
    pub min_x: i32,
    /// Largest ADT column (inclusive).
    pub max_x: i32,
    /// Smallest ADT row.
    pub min_y: i32,
    /// Largest ADT row (inclusive).
    pub max_y: i32,
}

impl Footprint {
    /// Tells whether ADT `(x, y)` lies inside the footprint.
    ///
    /// # Arguments
    ///
    /// * `x` - ADT column in the map's own numbering.
    /// * `y` - ADT row in the map's own numbering.
    ///
    /// # Returns
    ///
    /// True when both bounds include the ADT.
    #[must_use]
    pub fn contains(&self, x: i32, y: i32) -> bool {
        (self.min_x..=self.max_x).contains(&x) && (self.min_y..=self.max_y).contains(&y)
    }
}

/// ADTs of a map that are skipped on import because they are debug, cut content or empty void.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exclusion {
    /// No ADT is excluded.
    None,
    /// Isla de Gillijim on map 0: ADTs 25..=27 by 56..=57.
    GillijimIsland,
    /// GM Island on map 1: ADTs 0..=2 by 0..=2.
    GmIsland,
    /// The void border of Isla Zephras on map 2991: the 9 x 8 box except the 5 x 6 landmass at 27..=31 by 23..=28.
    ZephrasVoidBorder,
}

impl Exclusion {
    /// Tells whether an ADT is excluded from the import.
    ///
    /// # Arguments
    ///
    /// * `x` - ADT column in the map's own numbering.
    /// * `y` - ADT row in the map's own numbering.
    ///
    /// # Returns
    ///
    /// True when the ADT must be skipped.
    #[must_use]
    pub fn excludes(self, x: i32, y: i32) -> bool {
        match self {
            Self::None => false,
            Self::GillijimIsland => (25..=27).contains(&x) && (56..=57).contains(&y),
            Self::GmIsland => (0..=2).contains(&x) && (0..=2).contains(&y),
            Self::ZephrasVoidBorder => {
                (25..=33).contains(&x)
                    && (22..=29).contains(&y)
                    && !((27..=31).contains(&x) && (23..=28).contains(&y))
            }
        }
    }
}

/// Where one map sits on the world grid, and its import options.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placement {
    /// Client map id.
    pub map_id: u32,
    /// Internal name used in the client path, for example `azeroth`.
    pub internal_name: &'static str,
    /// World column of the map's ADT (0, 0).
    pub world_x: i32,
    /// World row of the map's ADT (0, 0).
    pub world_y: i32,
    /// The map's recorded ADT bounds in its own numbering.
    pub footprint: Footprint,
    /// ADTs skipped on import.
    pub exclusion: Exclusion,
    /// Minimum terrain altitude in yards; pixels below it are masked out. Used by Zephras only.
    pub min_terrain_z: Option<f64>,
    /// Luminance smoothstep range `(low, high)` for fading the dark MCCV rim. Used by Zephras only.
    pub mccv_void_fade: Option<(f64, f64)>,
}

impl Placement {
    /// Returns the rectangle of world cells the footprint covers, inclusive on both ends.
    ///
    /// # Returns
    ///
    /// `(min_x, max_x, min_y, max_y)` in world cells.
    #[must_use]
    pub fn world_rect(&self) -> (i32, i32, i32, i32) {
        (
            self.footprint.min_x + self.world_x,
            self.footprint.max_x + self.world_x,
            self.footprint.min_y + self.world_y,
            self.footprint.max_y + self.world_y,
        )
    }
}

/// The shipped layout: Kalimdor west, the Eastern Kingdoms east, Isla Zephras in the sea gap between them.
pub const LAYOUT: &[Placement] = &[
    Placement {
        map_id: 0,
        internal_name: "azeroth",
        world_x: 56,
        world_y: 18,
        footprint: Footprint {
            min_x: 23,
            max_x: 45,
            min_y: 20,
            max_y: 61,
        },
        exclusion: Exclusion::GillijimIsland,
        min_terrain_z: None,
        mccv_void_fade: None,
    },
    Placement {
        map_id: 1,
        internal_name: "kalimdor",
        world_x: 4,
        world_y: 32,
        footprint: Footprint {
            min_x: 0,
            max_x: 48,
            min_y: 0,
            max_y: 55,
        },
        exclusion: Exclusion::GmIsland,
        min_terrain_z: None,
        mccv_void_fade: None,
    },
    Placement {
        map_id: 2991,
        internal_name: "2991",
        world_x: 36,
        world_y: 17,
        footprint: Footprint {
            min_x: 25,
            max_x: 33,
            min_y: 22,
            max_y: 29,
        },
        exclusion: Exclusion::ZephrasVoidBorder,
        min_terrain_z: Some(200.0),
        mccv_void_fade: Some((0.15, 0.6)),
    },
];

/// Looks up the placement of a map id in a layout.
///
/// # Arguments
///
/// * `map_id` - The map id to find.
/// * `layout` - The layout to search, usually [`LAYOUT`].
///
/// # Returns
///
/// The matching placement.
///
/// # Errors
///
/// Returns [`EncodeError::Layout`] when the layout has no entry for the map.
pub fn placement_of(map_id: u32, layout: &[Placement]) -> Result<Placement, EncodeError> {
    layout
        .iter()
        .find(|placement| placement.map_id == map_id)
        .copied()
        .ok_or_else(|| {
            EncodeError::Layout(format!("map {map_id} has no entry in the world layout"))
        })
}

/// Maps an ADT of a placement to its world cell.
///
/// An ADT outside the recorded footprint is an error and is never clamped, because clamping would draw it over another
/// map.
///
/// # Arguments
///
/// * `placement` - Placement of the map the ADT belongs to.
/// * `x` - ADT column in the map's own numbering.
/// * `y` - ADT row in the map's own numbering.
///
/// # Returns
///
/// The world cell as `(column, row)`.
///
/// # Errors
///
/// Returns [`EncodeError::Layout`] when the ADT lies outside the footprint.
pub fn world_cell(placement: &Placement, x: i32, y: i32) -> Result<(i32, i32), EncodeError> {
    if !placement.footprint.contains(x, y) {
        return Err(EncodeError::Layout(format!(
            "ADT {x},{y} of map {} is outside its recorded footprint {:?}",
            placement.map_id, placement.footprint
        )));
    }
    Ok((x + placement.world_x, y + placement.world_y))
}

/// Checks that every placement fits the grid and no two placements overlap.
///
/// Overlap is checked on the rectangles that hold each footprint. This is conservative: two maps whose rectangles are
/// disjoint can never draw on the same cell.
///
/// # Arguments
///
/// * `placements` - The placements to check, usually [`LAYOUT`].
///
/// # Returns
///
/// `Ok(())` when the layout is consistent.
///
/// # Errors
///
/// Returns [`EncodeError::Layout`] for a duplicate map id, a rectangle outside the grid, or an overlap.
pub fn validate_layout(placements: &[Placement]) -> Result<(), EncodeError> {
    for (index, first) in placements.iter().enumerate() {
        if placements[..index]
            .iter()
            .any(|other| other.map_id == first.map_id)
        {
            return Err(EncodeError::Layout(format!(
                "map {} is placed twice",
                first.map_id
            )));
        }
        let (min_x, max_x, min_y, max_y) = first.world_rect();
        if min_x < 0 || min_y < 0 || max_x >= WORLD_SIZE_ADT || max_y >= WORLD_SIZE_ADT {
            return Err(EncodeError::Layout(format!(
                "map {} does not fit the world grid",
                first.map_id
            )));
        }
        for second in &placements[index + 1..] {
            let (s_min_x, s_max_x, s_min_y, s_max_y) = second.world_rect();
            if min_x <= s_max_x && s_min_x <= max_x && min_y <= s_max_y && s_min_y <= max_y {
                return Err(EncodeError::Layout(format!(
                    "maps {} and {} overlap on the world grid",
                    first.map_id, second.map_id
                )));
            }
        }
    }
    Ok(())
}
