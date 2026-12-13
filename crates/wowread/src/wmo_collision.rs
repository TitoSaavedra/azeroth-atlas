//! WMO collision reader: the root `MODD` doodad definitions and the group `MOVX`, `MOVI` and `MOPY` collision faces.

use crate::world_frame::ModelRef;

/// One `MODD` doodad definition of a WMO root: a model placed inside the WMO.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoDoodadDef {
    /// The doodad model, by `FileDataID` or by path.
    pub model: ModelRef,
    /// The 8 flag bits of the definition.
    pub flags: u8,
    /// Position in the WMO-local frame.
    pub position: [f32; 3],
    /// Orientation as the quaternion `(x, y, z, w)`.
    pub rotation: [f32; 4],
    /// Uniform scale.
    pub scale: f32,
}
