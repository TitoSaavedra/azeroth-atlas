//! Result types of the bake of one ADT: sub-tile blobs, baked links and statistics.

use crate::frame::AdtKey;

/// The bake result of one ADT, the input of [`crate::encode_wnav`].
#[derive(Clone, Debug, PartialEq)]
pub struct AdtBake {
    /// Map id of the ADT.
    pub map_id: u32,
    /// The ADT that was baked.
    pub adt: AdtKey,
    /// Sub-tiles per ADT edge (4 or 8).
    pub k: u8,
    /// The non-empty sub-tiles, in any order.
    pub subtiles: Vec<SubtileBlob>,
    /// The off-mesh links baked into this ADT.
    pub links: Vec<BakedLink>,
    /// Statistics of the whole ADT.
    pub stats: AdtStats,
}

/// One baked sub-tile: navmesh height range (not bias-corrected), polygon count, DNAV bytes and the indoor bits (one
/// per polygon in library order, LSB first) when `indoor_bits` is set.
#[derive(Clone, Debug, PartialEq)]
pub struct SubtileBlob {
    /// Sub-tile column inside the ADT.
    pub sc: u8,
    /// Sub-tile row inside the ADT.
    pub sr: u8,
    /// Lowest polygon and detail vertex height in yards, not bias-corrected.
    pub z_min: f32,
    /// Highest polygon and detail vertex height in yards, not bias-corrected.
    pub z_max: f32,
    /// Number of polygons of the sub-tile.
    pub polys: u32,
    /// The Detour tile bytes exactly as the library wrote them.
    pub dnav: Vec<u8>,
    /// One bit per polygon, LSB first, when indoor bits are baked.
    pub indoor: Option<Vec<u8>>,
    /// Statistics of the sub-tile.
    pub stats: SubtileStats,
}

/// An off-mesh link baked into an ADT and the sub-tile that holds its polygon.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BakedLink {
    /// Link id.
    pub link_id: u32,
    /// Sub-tile column of the link polygon.
    pub sc: u8,
    /// Sub-tile row of the link polygon.
    pub sr: u8,
}

/// Statistics of one sub-tile bake.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SubtileStats {
    /// Vertices of the navmesh.
    pub verts: u32,
    /// Triangles of the detail mesh.
    pub detail_tris: u32,
    /// Polygons per area id; index 0 is unused and indexes 1 to 8 are the surface areas.
    pub polys_by_area: [u32; 9],
    /// Polygon count over the polygon cap.
    pub cap_ratio: f32,
    /// Bake time in milliseconds.
    pub bake_ms: u32,
    /// Degenerate triangles dropped before the bake.
    pub degenerate_dropped: u64,
    /// Contours the library triangulated in part: `triangulation.failed_contours` of the library's bake output for
    /// this sub-tile.
    pub partial_contours: u32,
}

/// Statistics of one ADT bake.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct AdtStats {
    /// Polygons of the ADT.
    pub polys: u32,
    /// Polygons per area id; index 0 is unused and indexes 1 to 8 are the surface areas.
    pub polys_by_area: [u32; 9],
    /// Largest polygon cap ratio over the sub-tiles.
    pub max_cap_ratio: f32,
    /// Bake time of the ADT in milliseconds.
    pub bake_ms: u32,
}
