//! Pure parsers for the `WoW` client formats.
//!
//! The crate reads bytes only: inputs are byte slices, owned buffers or `Read + Seek` sources supplied by the caller.
//! It never touches the file system, the network, the environment, processes or threads. The `cli` crate performs all
//! I/O and passes the bytes in.
//!
//! Modules: `blte` (container decoding), `archive` and `index` (local CASC storage), `encoding` and `root` (content
//! key lookups), `casc` (the resolution facade), `build_info` (client build tables), `chunk` and `wdt` (IFF-style chunks
//! and the map descriptor), `adt` (terrain chunks of `_tex0.adt` and the root `.adt`), `listfile` (community listfile),
//! `blp` (texture decoding), `liquid` (`MH2O` liquid chunks).

#![deny(missing_docs)]
// Binary parsers index and narrow values by design; these pedantic style lints add noise without catching bugs, and the
// numeric casts are guarded by the layout each parser validates.
#![allow(
    clippy::similar_names,
    clippy::doc_markdown,
    clippy::must_use_candidate,
    clippy::float_cmp,
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    clippy::format_push_string,
    clippy::semicolon_if_nothing_returned,
    clippy::nonminimal_bool,
    clippy::type_complexity,
    clippy::single_match_else,
    clippy::too_many_lines,
    clippy::redundant_guards
)]

pub mod addon_cbor;
pub mod addon_questiedb;
pub mod adt;
pub mod adt_objects;
pub mod archive;
pub mod blp;
pub mod blte;
pub mod build_info;
pub mod casc;
pub mod chunk;
pub mod db2;
pub mod encoding;
pub mod error;
pub mod index;
pub mod liquid;
pub mod listfile;
pub mod m2;
pub mod root;
pub mod wdt;
pub mod wmo;

pub use error::{Result, WowReadError};

/// Length in bytes of a content key or an encoding key (MD5 digest).
pub const KEY_LEN: usize = 16;

/// A 16-byte content key or encoding key.
pub type Key = [u8; KEY_LEN];
