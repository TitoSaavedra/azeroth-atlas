//! Error type of the crate.

use crate::cost::CostProblem;
use crate::frame::{AdtKey, SubtileKey};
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
    /// A collision source pushed an item that breaks a rule of the sinks; the text names the rule.
    #[error("invalid input: {0}")]
    Input(String),
    /// A sub-tile holds more polygons or vertices than the limits allow; nothing is cut.
    #[error("tile cap in {sub:?}: {what} {count} over the limit {limit}")]
    TileCap {
        /// The sub-tile that broke the cap.
        sub: SubtileKey,
        /// What was counted, `"polys"` or `"verts"`, or the name of a library format limit.
        what: &'static str,
        /// The count that broke the limit (for a library format limit, the first count over it).
        count: u32,
        /// The limit.
        limit: u32,
    },
    /// The vertical range of a sub-tile does not fit the library height grid.
    #[error("vertical span of {span_yd} yd in {sub:?} does not fit the height grid")]
    VerticalSpan {
        /// The sub-tile with the span.
        sub: SubtileKey,
        /// Height of the bake column in yards.
        span_yd: f32,
    },
    /// The bake of a sub-tile needs more memory than the limits allow.
    #[error("memory cap in {sub:?}")]
    MemoryCap {
        /// The sub-tile that broke the cap.
        sub: SubtileKey,
    },
    /// An off-mesh link ends more than one sub-tile away from the sub-tile of its end `a`.
    #[error("link {link_id} ends out of reach")]
    LinkOutOfReach {
        /// Id of the link.
        link_id: u32,
    },
    /// The navigation library failed; `op` names the step and `detail` is the library message.
    #[error("library error in {op}: {detail}")]
    Library {
        /// The step that failed.
        op: &'static str,
        /// The library error as text.
        detail: String,
    },
    /// The ADT is not baked in this generation.
    #[error("{0:?} is not known to the world")]
    NotKnown(AdtKey),
    /// The SHA-256 of the file differs from the one the generation records for the ADT.
    #[error("file of {adt:?} does not match the generation hash")]
    HashMismatch {
        /// The ADT whose file was refused.
        adt: AdtKey,
    },
    /// The file was baked with another settings hash or sub-tile count than the world's.
    #[error("file was baked with other settings")]
    SettingsMismatch,
    /// The file belongs to another map.
    #[error("file belongs to another map")]
    WrongMap,
    /// The file holds another ADT than the one asked for.
    #[error("file holds another ADT")]
    WrongAdt,
    /// The ADT is already resident.
    #[error("{0:?} is already resident")]
    AlreadyResident(AdtKey),
    /// The prepared ADT was made by another world.
    #[error("prepared ADT belongs to another world")]
    ForeignPrepared,
    /// The ADT is not resident.
    #[error("{0:?} is not resident")]
    NotResident(AdtKey),
    /// A cost profile broke one or more rules; every broken rule is listed.
    #[error("invalid cost profile: {0:?}")]
    InvalidCost(Vec<CostProblem>),
    /// A polygon handle, snap or corridor was made by another world than the query's.
    #[error("handle belongs to another world")]
    ForeignHandle,
    /// No resident tile of the world holds a link with this id.
    #[error("unknown link {0}")]
    UnknownLink(u32),
}
