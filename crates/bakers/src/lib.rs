//! Pure transforms and encoders of the importer.
//!
//! The crate holds no I/O, no threads and no logging. The `cli` crate reads the inputs, calls these functions and
//! writes the outputs. Modules:
//! - `buildings`: pure `WMB2` v2/v3 mesh encoders, building texture exports (KTX2 and WebP), Lanczos resampler, LRU cache and foliage filter;
//! - `coast`: two-pass Chamfer coast distance field and `WCST` v1 encoder/decoder;
//! - `collision`: the pure collision gather of the navmesh bake (terrain triangles, impassable bands, hole chunks, ADT liquid cells, hazard sets and the input file list);
//! - `constants`: values shared with the engine (terrain exaggeration, height compensation, Terrain-RGB encoding);
//! - `navsource`: the navmesh collision source of one collision gather (solid triangles, liquid surfaces, area paints and off-mesh links);
//! - `navcheck`: pure raw-collision checks of a navmesh path (wall hits and cliff drops);
//! - `error`: the error type of the encoders;
//! - `world`: the shared world grid, the continent layout and its validation;
//! - `tiles`: tile addressing, the world pyramid and the minimap split;
//! - `terrain_hd`: the HD terrain bake of one ADT (layer blending, shading, masks, quadrant cut and edge bleed);
//! - `terrain_rgb`: Terrain-RGB height encoding and the lossless PNG wrapper;
//! - `ktx2`: the KTX2 container with Zstd or Zlib supercompression per level;
//! - `meshopt`: pure meshoptimizer v0 vertex buffer and v1 index buffer codecs;
//! - `walk`: the pure `WWLK` v1 walkability overlay encoder, its Rust decoder and the golden fixture input;
//! - `webp`: lossy WebP encoding (fallback and export) and WebP decoding for the pyramid.

#![deny(missing_docs)]

pub mod buildings;
pub mod coast;
pub mod collision;
pub mod constants;
pub mod error;
pub mod ktx2;
pub mod meshopt;
pub mod navcheck;
pub mod navsource;
pub mod terrain_hd;
pub mod terrain_rgb;
pub mod tiles;
pub mod walk;
pub mod webp;
pub mod world;

pub use error::EncodeError;
