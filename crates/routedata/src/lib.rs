//! Pure route-data formats.
//!
//! The crate reads and writes bytes only: inputs are byte slices supplied by the caller. It never touches the file
//! system, the network, the environment, processes or threads, and it logs nothing. The `cli` crate performs all I/O.
//!
//! Modules: `settings` (every constant a lead check can change) and `curated` (the curated transport file: its field
//! table, parser and elevator geometry hash).

#![deny(missing_docs)]

pub mod curated;
pub mod settings;
