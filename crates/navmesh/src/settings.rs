//! Bake settings, their validation and their hash.

use crate::area::{AREAS, MERGED_AREAS, PAINT_ORDER};
use crate::error::NavError;
use crate::frame::TILE_YD;
use crate::hash::fnv1a64;

/// Agent size of the product bake as `(radius cells, height cells)`; the one place it changes.
pub const PRODUCT_AGENT: (u16, u16) = (1, 10);

/// Library tag hashed into the settings hash.
const LIBRARY_TAG: u32 = 0x0002_0006;

/// One numeric rule of [`NavSettings::validate`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsRule {
    /// `subtiles_per_adt` is 4 or 8.
    SubtilesPerAdt,
    /// `cells_per_adt` is non-zero and divisible by `subtiles_per_adt`.
    CellsPerAdt,
    /// `cell_height_yd` is finite and above 0.
    CellHeight,
    /// `0 < steep_from_deg <= max_slope_deg < 90`, all finite.
    SlopeAngles,
    /// When the steep band exists, the climb covers it.
    SlopeBand,
    /// `1 <= agent_height_cells < 8191`.
    AgentHeight,
    /// `climb_cells >= 1`.
    Climb,
    /// `max_verts_per_poly` is 3 to 6.
    VertsPerPoly,
    /// `max_simplification_error` is finite and at least 0.
    Simplification,
    /// Both detail sample values are finite and at least 0.
    DetailSample,
    /// `0 < surface_min_depth_yd < deep_from_depth_yd`, finite.
    LiquidDepths,
    /// The agent radius leaves room inside the sub-tile border.
    Border,
}

/// Bake settings. Integer cell counts are authoritative; yards are derived.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct NavSettings {
    /// Cells along one ADT edge.
    pub cells_per_adt: u16,
    /// Sub-tiles along one ADT edge (4 or 8).
    pub subtiles_per_adt: u8,
    /// Cell height in yards.
    pub cell_height_yd: f32,
    /// Agent radius in cells.
    pub agent_radius_cells: u16,
    /// Agent height in cells.
    pub agent_height_cells: u16,
    /// Climbable height in cells.
    pub climb_cells: u16,
    /// Steepest walkable slope in degrees.
    pub max_slope_deg: f32,
    /// Slope from which ground is `Steep`, in degrees.
    pub steep_from_deg: f32,
    /// Longest contour edge in cells.
    pub max_edge_len_cells: u16,
    /// Contour simplification error in cells.
    pub max_simplification_error: f32,
    /// Smallest region in cells.
    pub min_region_area_cells: u32,
    /// Region merge threshold in cells.
    pub merge_region_area_cells: u32,
    /// Most vertices of one polygon.
    pub max_verts_per_poly: u8,
    /// Detail mesh sample distance in cells.
    pub detail_sample_dist_cells: f32,
    /// Detail mesh sample error in yards.
    pub detail_sample_max_error_yd: f32,
    /// Shallowest liquid depth that makes a surface, in yards.
    pub surface_min_depth_yd: f32,
    /// Depth from which water is deep, in yards.
    pub deep_from_depth_yd: f32,
    /// Whether indoor bits are baked.
    pub indoor_bits: bool,
}

impl NavSettings {
    /// The product settings for `k` sub-tiles per ADT edge, with `indoor_bits` enabled.
    ///
    /// # Arguments
    ///
    /// * `k` - Sub-tiles per ADT edge (`4` or `8`).
    ///
    /// # Returns
    ///
    /// The product [`NavSettings`].
    ///
    /// # Errors
    /// `NavError::InvalidSettings` when `k` is not 4 or 8.
    pub fn product(k: u8) -> Result<Self, NavError> {
        if k != 4 && k != 8 {
            return Err(NavError::InvalidSettings(vec![
                SettingsRule::SubtilesPerAdt,
            ]));
        }
        Ok(Self {
            cells_per_adt: 2000,
            subtiles_per_adt: k,
            cell_height_yd: 0.2,
            agent_radius_cells: PRODUCT_AGENT.0,
            agent_height_cells: PRODUCT_AGENT.1,
            climb_cells: 4,
            max_slope_deg: 50.0,
            steep_from_deg: 46.0,
            max_edge_len_cells: 48,
            max_simplification_error: 1.3,
            min_region_area_cells: 64,
            merge_region_area_cells: 400,
            max_verts_per_poly: 6,
            detail_sample_dist_cells: 6.0,
            detail_sample_max_error_yd: 0.2,
            surface_min_depth_yd: 0.6,
            deep_from_depth_yd: 1.5,
            indoor_bits: true,
        })
    }

    /// `TILE_YD / cells_per_adt`, the cell size in yards.
    #[must_use]
    pub fn cell_size_yd(&self) -> f64 {
        TILE_YD / f64::from(self.cells_per_adt)
    }

    /// `cell_height_yd`, subtracted from every reported height.
    #[must_use]
    pub fn surface_bias_yd(&self) -> f32 {
        self.cell_height_yd
    }

    /// Checks every numeric rule at once, for any values; it never requires the product values.
    ///
    /// # Errors
    /// `NavError::InvalidSettings` listing every broken rule.
    pub fn validate(&self) -> Result<(), NavError> {
        let mut broken = Vec::new();
        let k = u32::from(self.subtiles_per_adt);
        let cells = u32::from(self.cells_per_adt);

        if k != 4 && k != 8 {
            broken.push(SettingsRule::SubtilesPerAdt);
        }
        if cells == 0 || (k != 0 && cells % k != 0) {
            broken.push(SettingsRule::CellsPerAdt);
        }
        let height_ok = self.cell_height_yd.is_finite() && self.cell_height_yd > 0.0;
        if !height_ok {
            broken.push(SettingsRule::CellHeight);
        }
        let angles_ok = self.steep_from_deg.is_finite()
            && self.max_slope_deg.is_finite()
            && self.steep_from_deg > 0.0
            && self.steep_from_deg <= self.max_slope_deg
            && self.max_slope_deg < 90.0;
        if !angles_ok {
            broken.push(SettingsRule::SlopeAngles);
        }
        let has_band = angles_ok && self.steep_from_deg < self.max_slope_deg;
        if has_band && height_ok && cells != 0 {
            let climb = f64::from(self.climb_cells) * f64::from(self.cell_height_yd);
            let needed =
                2.0 * self.cell_size_yd() * f64::from(self.max_slope_deg).to_radians().tan();
            let covers_band = climb >= needed;
            if !covers_band {
                broken.push(SettingsRule::SlopeBand);
            }
        }
        if self.agent_height_cells < 1 || self.agent_height_cells >= 8191 {
            broken.push(SettingsRule::AgentHeight);
        }
        if self.climb_cells < 1 {
            broken.push(SettingsRule::Climb);
        }
        if !(3..=6).contains(&self.max_verts_per_poly) {
            broken.push(SettingsRule::VertsPerPoly);
        }
        if !(self.max_simplification_error.is_finite() && self.max_simplification_error >= 0.0) {
            broken.push(SettingsRule::Simplification);
        }
        let detail_ok = [
            self.detail_sample_dist_cells,
            self.detail_sample_max_error_yd,
        ]
        .iter()
        .all(|v| v.is_finite() && *v >= 0.0);
        if !detail_ok {
            broken.push(SettingsRule::DetailSample);
        }
        let depths_ok = self.surface_min_depth_yd.is_finite()
            && self.deep_from_depth_yd.is_finite()
            && self.surface_min_depth_yd > 0.0
            && self.surface_min_depth_yd < self.deep_from_depth_yd;
        if !depths_ok {
            broken.push(SettingsRule::LiquidDepths);
        }
        if let Some(per_subtile) = cells.checked_div(k) {
            let room = per_subtile / 2;
            if u32::from(self.agent_radius_cells) + 3 >= room {
                broken.push(SettingsRule::Border);
            }
        }

        if broken.is_empty() {
            Ok(())
        } else {
            Err(NavError::InvalidSettings(broken))
        }
    }

    /// FNV-1a 64 over [`NavSettings::canonical_bytes`].
    #[must_use]
    pub fn settings_hash(&self) -> u64 {
        fnv1a64(&self.canonical_bytes())
    }

    /// The canonical bytes of the settings: the ASCII tag `wnav-settings-v1`, every field in declaration order
    /// (integers little-endian, `f32` as IEEE bits, `bool` as one byte), the library tag `0x0002_0006`, then for
    /// each row of `AREAS` its id, name bytes, flag and producer bytes, then the ids of `PAINT_ORDER` and
    /// `MERGED_AREAS`. Default costs and exclusions are not included.
    #[must_use]
    pub fn canonical_bytes(&self) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"wnav-settings-v1");
        b.extend_from_slice(&self.cells_per_adt.to_le_bytes());
        b.push(self.subtiles_per_adt);
        b.extend_from_slice(&self.cell_height_yd.to_bits().to_le_bytes());
        b.extend_from_slice(&self.agent_radius_cells.to_le_bytes());
        b.extend_from_slice(&self.agent_height_cells.to_le_bytes());
        b.extend_from_slice(&self.climb_cells.to_le_bytes());
        b.extend_from_slice(&self.max_slope_deg.to_bits().to_le_bytes());
        b.extend_from_slice(&self.steep_from_deg.to_bits().to_le_bytes());
        b.extend_from_slice(&self.max_edge_len_cells.to_le_bytes());
        b.extend_from_slice(&self.max_simplification_error.to_bits().to_le_bytes());
        b.extend_from_slice(&self.min_region_area_cells.to_le_bytes());
        b.extend_from_slice(&self.merge_region_area_cells.to_le_bytes());
        b.push(self.max_verts_per_poly);
        b.extend_from_slice(&self.detail_sample_dist_cells.to_bits().to_le_bytes());
        b.extend_from_slice(&self.detail_sample_max_error_yd.to_bits().to_le_bytes());
        b.extend_from_slice(&self.surface_min_depth_yd.to_bits().to_le_bytes());
        b.extend_from_slice(&self.deep_from_depth_yd.to_bits().to_le_bytes());
        b.push(u8::from(self.indoor_bits));
        b.extend_from_slice(&LIBRARY_TAG.to_le_bytes());
        for row in &AREAS {
            b.push(row.area as u8);
            b.extend_from_slice(row.name.as_bytes());
            b.extend_from_slice(&row.flag.to_le_bytes());
            b.extend_from_slice(row.producer.as_bytes());
        }
        b.extend(PAINT_ORDER.iter().map(|a| *a as u8));
        b.extend(MERGED_AREAS.iter().map(|a| *a as u8));
        b
    }

    /// The product settings (`k` 4 or 8) whose hash is `hash`, or `None`.
    #[must_use]
    pub fn product_with_hash(hash: u64) -> Option<Self> {
        [4u8, 8u8]
            .into_iter()
            .filter_map(|k| Self::product(k).ok())
            .find(|settings| settings.settings_hash() == hash)
    }
}
