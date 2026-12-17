//! Pure route-data formats.
//!
//! The crate reads and writes bytes only: inputs are byte slices supplied by the caller. It never touches the file
//! system, the network, the environment, processes or threads, and it logs nothing. The `cli` crate performs all I/O.
//!
//! Modules: `settings` (every constant a lead check can change), `curated` (the curated transport file: its field
//! table, parser and elevator geometry hash), `grid` (`WARG` v1 area grids), `snapshot` (the route snapshot), `index`
//! (the route index and the generation input), `data` (the router's assembled view), `levels` (zone level sources
//! and parent inheritance), `hubs` (enemy hubs and sanctuaries), `import` (client-table inputs and the snapshot
//! builder) and `danger` (level and enemy-hub checks on the route data).

#![deny(missing_docs)]

pub mod curated;
pub mod danger;
pub mod data;
pub mod grid;
pub mod hubs;
pub mod import;
pub mod index;
pub mod levels;
pub mod settings;
pub mod snapshot;
