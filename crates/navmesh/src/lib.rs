//! Pure adapter crate over the Recast and Detour port.
//!
//! This crate is the only one that names the navigation library. It performs no I/O, starts no threads and logs
//! nothing. No library type appears in its public interface. This first part holds the foundation: the world frame
//! and keys ([`frame`]), the area table ([`area`]), the bake settings and their hash ([`settings`]), the hashes
//! ([`hash`]), the budget constants ([`budget`]), the bake result types ([`bake`]), the `WNAV` tile file ([`wnav`])
//! and the error type ([`error`]).
#![deny(missing_docs, unreachable_pub)]

pub mod area;
pub mod bake;
pub mod budget;
mod dnav;
pub mod error;
pub mod frame;
pub mod hash;
pub mod settings;
pub mod wnav;

pub use area::{AREAS, AreaRow, AreaSet, DefaultCost, MERGED_AREAS, PAINT_ORDER, SurfaceArea};
pub use bake::{AdtBake, AdtStats, BakedLink, SubtileBlob, SubtileStats};
pub use budget::{
    ADT_BAKE_MAX_MS, ADT_BAKE_MEDIAN_MS, ISLANDS_RESERVE_MIB, JOB_PEAK_BYTES,
    RESIDENT_BYTES_PER_FILE_BYTE, SUBTILE_LIBRARY_BYTES, WNAV_MAX_BYTES, WNAV_P95_BYTES,
    WWLK_P95_BYTES,
};
pub use error::NavError;
pub use frame::{AdtKey, BakeBox, HALF_MAP_YD, SubtileKey, TILE_YD, WorldPoint, south_east};
pub use hash::{
    BAKE_CODE_VERSION, InputHashParts, LinkRecord, fnv1a64, hex, hex16, input_hash, sha256,
};
pub use settings::{NavSettings, PRODUCT_AGENT, SettingsRule};
pub use wnav::{WNAV_VERSION, WnavHeader, encode_wnav, read_wnav_header};
