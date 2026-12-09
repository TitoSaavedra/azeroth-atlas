//! Foliage bakers: `WTI1` instance tiles, the stable species hash and near-camera `WMSH` meshes with their atlas WebP.
//!
//! Port of the pure parts of the Python importer's foliage code (`foliage.py`, `foliage_mesh.py`). The census, the
//! CASC reads and the rendering of the impostor atlases live in the `cli` crate and in `wowread`.

pub mod mesh;
pub mod wti;
