//! Pure route-data formats.
//!
//! The crate reads and writes bytes only: inputs are byte slices supplied by the caller. It never touches the file
//! system, the network, the environment, processes or threads, and it logs nothing. The `cli` crate performs all I/O.
//!
//! Modules: `settings` (every constant a lead check can change), `curated` (the curated transport file: its field
//! table, parser and elevator geometry hash), `grid` (`WARG` v1 area grids), `snapshot` (the route snapshot), `index`
//! (the route index and the generation input) and `data` (the router's assembled view).

#![deny(missing_docs)]

pub mod curated;
pub mod data;
pub mod grid;
pub mod index;
pub mod settings;
pub mod snapshot;
