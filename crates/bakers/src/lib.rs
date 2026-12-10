//! Pure transforms and encoders of the importer.
//!
//! The crate holds no I/O, no threads and no logging. The `cli` crate reads the inputs, calls these functions and
//! writes the outputs. Modules:
//! - `buildings`: pure `WMB2` v2/v3 mesh encoders, building texture exports (KTX2 and WebP), Lanczos resampler, LRU cache and foliage filter;
//! - `coast`: two-pass Chamfer coast distance field and `WCST` v1 encoder/decoder;
//! - `constants`: values shared with the engine (terrain exaggeration, height compensation, Terrain-RGB encoding);
//! - `dem`: Terrain-RGB elevation tiles (`z0..z7`) of the DEM pyramid;
//! - `error`: the error type of the encoders;
//! - `world`: the shared world grid, the continent layout and its validation;
//! - `tiles`: tile addressing, the world pyramid and the minimap split;
//! - `terrain_hd`: the HD terrain bake of one ADT (layer blending, shading, masks, quadrant cut and edge bleed);
//! - `terrain_rgb`: Terrain-RGB height encoding and the lossless PNG wrapper;
//! - `ktx2`: the KTX2 container with Zstd or Zlib supercompression per level;
//! - `liquid`: liquid classification, transparency masks, downhill flow and the RGB world liquid map;
//! - `meshopt`: pure meshoptimizer v0 vertex buffer and v1 index buffer codecs;
//! - `webp`: lossy WebP encoding (fallback and export) and WebP decoding for the pyramid.

#![deny(missing_docs)]

pub mod buildings;
pub mod coast;
pub mod constants;
pub mod dem;
pub mod error;
pub mod ktx2;
pub mod liquid;
pub mod meshopt;
pub mod terrain_hd;
pub mod terrain_rgb;
pub mod tiles;
pub mod webp;
pub mod world;

pub use error::EncodeError;
