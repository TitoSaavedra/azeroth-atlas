//! Surface area table shared by the bake and the queries.

use crate::error::NavError;

/// Surface area ids as painted into the navmesh polygons.
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum SurfaceArea {
    /// Fatigue water.
    Fatigue = 1,
    /// Deep water.
    DeepWater = 2,
    /// Shallow water.
    ShallowWater = 3,
    /// Hazard (lava and the like).
    Hazard = 4,
    /// Impassable surface.
    Impassable = 5,
    /// Elevator platform.
    Elevator = 6,
    /// Steep slope.
    Steep = 7,
    /// Ordinary ground.
    Ground = 8,
}

impl SurfaceArea {
    /// The area with the id `id`.
    ///
    /// # Errors
    /// `NavError::UnknownArea(id)` for 0 and 9 to 255.
    pub fn from_id(id: u8) -> Result<Self, NavError> {
        match id {
            1 => Ok(Self::Fatigue),
            2 => Ok(Self::DeepWater),
            3 => Ok(Self::ShallowWater),
            4 => Ok(Self::Hazard),
            5 => Ok(Self::Impassable),
            6 => Ok(Self::Elevator),
            7 => Ok(Self::Steep),
            8 => Ok(Self::Ground),
            other => Err(NavError::UnknownArea(other)),
        }
    }

    /// Polygon flag `1 | (1 << id)`.
    #[must_use]
    pub fn flag(self) -> u16 {
        1 | (1 << (self as u8))
    }
}

/// A set of areas, one bit per area id.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AreaSet(pub u16);

impl AreaSet {
    /// Whether the set holds `a`.
    #[must_use]
    pub fn contains(&self, a: SurfaceArea) -> bool {
        self.0 & (1 << (a as u8)) != 0
    }

    /// The set with `a` added.
    #[must_use]
    pub fn with(self, a: SurfaceArea) -> Self {
        Self(self.0 | (1 << (a as u8)))
    }
}

/// Default traversal cost of an area.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DefaultCost {
    /// The area is never costed.
    NotApplicable,
    /// A fixed cost factor.
    Fixed(f32),
    /// Ground cost, or the swim cost when swimming is cheaper.
    GroundOverSwim,
    /// A factor derived from the slope.
    SteepFactor,
}

/// One row of the area table.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AreaRow {
    /// The area.
    pub area: SurfaceArea,
    /// Name, equal to the variant name.
    pub name: &'static str,
    /// Polygon flag of the area.
    pub flag: u16,
    /// Default cost.
    pub default_cost: DefaultCost,
    /// Whether queries exclude the area by default.
    pub default_excluded: bool,
    /// Bake steps that produce the area.
    pub producer: &'static str,
}

/// The area table, ids 1 to 8 in order.
pub const AREAS: [AreaRow; 8] = [
    AreaRow {
        area: SurfaceArea::Fatigue,
        name: "Fatigue",
        flag: 0x0003,
        default_cost: DefaultCost::GroundOverSwim,
        default_excluded: true,
        producer: "liquid-surface-fatigue;paint-fatigue",
    },
    AreaRow {
        area: SurfaceArea::DeepWater,
        name: "DeepWater",
        flag: 0x0005,
        default_cost: DefaultCost::GroundOverSwim,
        default_excluded: false,
        producer: "liquid-surface-deep;paint-deep-floor",
    },
    AreaRow {
        area: SurfaceArea::ShallowWater,
        name: "ShallowWater",
        flag: 0x0009,
        default_cost: DefaultCost::Fixed(1.0),
        default_excluded: false,
        producer: "liquid-surface-shallow;paint-shallow-floor",
    },
    AreaRow {
        area: SurfaceArea::Hazard,
        name: "Hazard",
        flag: 0x0011,
        default_cost: DefaultCost::NotApplicable,
        default_excluded: true,
        producer: "paint-hazard",
    },
    AreaRow {
        area: SurfaceArea::Impassable,
        name: "Impassable",
        flag: 0x0021,
        default_cost: DefaultCost::Fixed(1.0),
        default_excluded: true,
        producer: "paint-impassable",
    },
    AreaRow {
        area: SurfaceArea::Elevator,
        name: "Elevator",
        flag: 0x0041,
        default_cost: DefaultCost::Fixed(1.0),
        default_excluded: false,
        producer: "offmesh-elevator",
    },
    AreaRow {
        area: SurfaceArea::Steep,
        name: "Steep",
        flag: 0x0081,
        default_cost: DefaultCost::SteepFactor,
        default_excluded: false,
        producer: "solid-slope-46-50",
    },
    AreaRow {
        area: SurfaceArea::Ground,
        name: "Ground",
        flag: 0x0101,
        default_cost: DefaultCost::Fixed(1.0),
        default_excluded: false,
        producer: "solid-slope-0-46",
    },
];

/// Order in which painted areas overwrite each other.
pub const PAINT_ORDER: [SurfaceArea; 5] = [
    SurfaceArea::ShallowWater,
    SurfaceArea::DeepWater,
    SurfaceArea::Impassable,
    SurfaceArea::Fatigue,
    SurfaceArea::Hazard,
];

/// Areas that the bake merges into one surface.
pub const MERGED_AREAS: [SurfaceArea; 5] = [
    SurfaceArea::Fatigue,
    SurfaceArea::DeepWater,
    SurfaceArea::ShallowWater,
    SurfaceArea::Steep,
    SurfaceArea::Ground,
];
