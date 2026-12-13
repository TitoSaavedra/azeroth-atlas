//! Error type of the crate.

use crate::settings::SettingsRule;

/// Errors raised by this crate. No variant holds a library type.
#[derive(Debug, thiserror::Error)]
pub enum NavError {
    /// An argument broke a rule; the text names the rule.
    #[error("invalid argument: {0}")]
    InvalidArgument(&'static str),
    /// An area id outside 1 to 8.
    #[error("unknown area id {0}")]
    UnknownArea(u8),
    /// Bake settings broke one or more rules; every broken rule is listed.
    #[error("invalid settings: {0:?}")]
    InvalidSettings(Vec<SettingsRule>),
    /// A file does not start with the `WNAV` magic.
    #[error("bad magic")]
    BadMagic,
    /// A `WNAV` file has a version other than the one this crate reads.
    #[error("unsupported version {0}")]
    UnsupportedVersion(u16),
    /// The input ends before a field or section it announces.
    #[error("truncated input")]
    Truncated,
    /// A structural rule of a file is broken; the text names the rule.
    #[error("bad layout: {0}")]
    BadLayout(&'static str),
}
