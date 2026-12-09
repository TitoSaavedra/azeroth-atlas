//! Readers of the WoW addon data the importer decodes. Each submodule owns the file I/O of one addon; the parsing lives in
//! `wowread`, which takes the bytes or text as input.

pub mod questiedb;
