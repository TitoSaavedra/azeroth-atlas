//! Pure transforms and encoders of the importer.
//!
//! The crate holds no I/O, no threads and no logging. The `cli` crate reads the inputs, calls these functions and
//! writes the outputs. Modules:
//! - `constants`: values shared with the engine (terrain exaggeration, height compensation, Terrain-RGB encoding);
//! - `error`: the error type of the encoders;
//! - `world`: the shared world grid, the continent layout and its validation;
//! - `tiles`: tile addressing, the world pyramid and the minimap split;
//! - `terrain_hd`: the HD terrain bake of one ADT (layer blending, shading, masks, quadrant cut and edge bleed);
//! - `terrain_rgb`: Terrain-RGB height encoding and the lossless PNG wrapper;
//! - `ktx2`: the KTX2 container with Zstd supercompression per level;
//! - `webp`: lossy WebP encoding (fallback and export) and WebP decoding for the pyramid.

#![deny(missing_docs)]

pub mod constants;
pub mod error;
pub mod ktx2;
pub mod terrain_hd;
pub mod terrain_rgb;
pub mod tiles;
pub mod webp;
pub mod world;

pub use error::EncodeError;
