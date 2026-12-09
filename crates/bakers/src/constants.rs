//! Constants shared by the importer and the engine.
//!
//! The engine reads the same values from its shared constants file. A golden test fails when the two disagree
//! (spec-delta requirement I5).

/// Vertical exaggeration of the terrain. Applied to every DEM height in the engine's vertex shader.
pub const TERRAIN_EXAGGERATION: f32 = 0.55;

/// Height compensation for building placements under 250 yards: `z > anchor` becomes
/// `anchor + (z - anchor) / BUILDING_HEIGHT_COMPENSATION`.
pub const BUILDING_HEIGHT_COMPENSATION: f32 = 0.55;

/// Offset of the Terrain-RGB encoding, in yards: a height of `-10000` encodes as zero.
pub const TERRAIN_RGB_OFFSET: f64 = -10_000.0;

/// Yards per Terrain-RGB step: each step of the 24-bit value is one tenth of a yard.
pub const TERRAIN_RGB_STEP: f64 = 0.1;

/// Highest height the Terrain-RGB encoding represents, in yards.
pub const TERRAIN_RGB_MAX_HEIGHT: f64 = 1_667_721.5;
