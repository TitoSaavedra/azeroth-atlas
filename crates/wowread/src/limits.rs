//! Upper bounds that the parsers enforce before they allocate.

/// Upper bounds a parser enforces before allocating.
///
/// A declared count above its bound makes the parser fail with [`crate::WowReadError::LimitExceeded`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParseLimits {
    /// Most groups a WMO root may declare.
    pub max_wmo_groups: u32,
    /// Most vertices (`MOVX`) a WMO group may declare; `MOVI` indices cap at 65,536 by type.
    pub max_group_vertices: u32,
    /// Most faces a WMO group may declare.
    pub max_group_faces: u32,
    /// Most doodad definitions a WMO root may declare.
    pub max_doodads: u32,
    /// Most collision indices an M2 model may declare.
    pub max_m2_collision_indices: u32,
}

impl Default for ParseLimits {
    /// Builds the default bounds.
    ///
    /// # Returns
    ///
    /// 4,096 groups, 1,048,576 group vertices, 1,048,576 group faces, 65,536 doodads and 1,048,576 M2 collision
    /// indices.
    fn default() -> Self {
        Self {
            max_wmo_groups: 4_096,
            max_group_vertices: 1_048_576,
            max_group_faces: 1_048_576,
            max_doodads: 65_536,
            max_m2_collision_indices: 1_048_576,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ParseLimits;

    #[test]
    fn default_matches_the_documented_values() {
        let limits = ParseLimits::default();
        assert_eq!(limits.max_wmo_groups, 4_096);
        assert_eq!(limits.max_group_vertices, 1_048_576);
        assert_eq!(limits.max_group_faces, 1_048_576);
        assert_eq!(limits.max_doodads, 65_536);
        assert_eq!(limits.max_m2_collision_indices, 1_048_576);
    }
}
