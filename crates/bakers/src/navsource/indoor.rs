//! The indoor test of [`NavSource`]: whether the nearest-in-z collision face under a point belongs to an interior
//! WMO group.

use navmesh::{IndoorSource, NavError, WorldPoint};
use wowread::wmo_collision::WMO_GROUP_FLAG_INTERIOR;

use crate::collision::TriangleSource;

use super::NavSource;

/// Whether a C1 triangle source belongs to a WMO interior group.
///
/// # Arguments
///
/// * `source` - The triangle source from the collision gather.
///
/// # Returns
///
/// `true` when `source` is a `Wmo` or `WmoDoodad` face whose `group_flags` have
/// [`WMO_GROUP_FLAG_INTERIOR`] (`0x2000`) set.
fn is_interior_source(source: &TriangleSource) -> bool {
    match source {
        TriangleSource::Wmo { group_flags, .. } | TriangleSource::WmoDoodad { group_flags, .. } => {
            (group_flags & WMO_GROUP_FLAG_INTERIOR) != 0
        }
        TriangleSource::Terrain { .. } | TriangleSource::M2 { .. } => false,
    }
}

impl IndoorSource for NavSource<'_> {
    /// True when the nearest-in-z collision face under `p` within `max_dz` is a WMO or WMO-doodad face of an
    /// interior group.
    ///
    /// Every C1 triangle whose XY projection contains `p` (edges inclusive within `1e-4` yd) and whose plane height
    /// lies within `max_dz` below or above `p.z` competes; ties in vertical distance go to the lower C1 triangle id.
    ///
    /// # Arguments
    ///
    /// * `p` - The query point in frame F.
    /// * `max_dz` - Maximum vertical distance in yards between `p.z` and the face plane; must be finite and
    ///   non-negative.
    ///
    /// # Returns
    ///
    /// `true` when the nearest qualifying collision face belongs to an interior WMO group, `false` otherwise.
    ///
    /// # Errors
    ///
    /// `NavError::Input` when `p` has a non-finite coordinate or `max_dz` is negative or non-finite.
    fn is_indoor(&self, p: WorldPoint, max_dz: f32) -> Result<bool, NavError> {
        let point_finite = p.x.is_finite() && p.y.is_finite() && p.z.is_finite();
        if !point_finite {
            return Err(NavError::Input(
                "indoor query point is not finite".to_string(),
            ));
        }
        let max_dz_valid = max_dz.is_finite() && max_dz >= 0.0;
        if !max_dz_valid {
            return Err(NavError::Input(
                "indoor query max_dz must be finite and non-negative".to_string(),
            ));
        }
        let hits = self.triangle_bins.under(f64::from(p.x), f64::from(p.y));
        let mut nearest: Option<(u32, f32)> = None;
        for (id, height) in hits {
            let dz = (height - p.z).abs();
            if dz > max_dz {
                continue;
            }
            // `TriangleBins::under` yields ids in strictly ascending order, so strict `<` breaks z ties by lower id.
            let is_closer = nearest.is_none_or(|(_, best_dz)| dz < best_dz);
            if is_closer {
                nearest = Some((id, dz));
            }
        }
        let is_indoor = nearest
            .and_then(|(id, _)| usize::try_from(id).ok())
            .and_then(|slot| self.tc.sources.get(slot))
            .is_some_and(is_interior_source);
        Ok(is_indoor)
    }
}
