//! Error type of the bakers and encoders.

use thiserror::Error;

/// Error returned by the transforms and encoders in `bakers`.
#[derive(Debug, Error)]
pub enum EncodeError {
    /// An input does not satisfy the transform's preconditions (sizes, counts, ranges).
    #[error("invalid input: {0}")]
    InvalidInput(String),
    /// The layout table is invalid: a map is misplaced, overlaps another map, or an ADT is outside its footprint.
    #[error("layout error: {0}")]
    Layout(String),
    /// An image codec failed (PNG or WebP decoding, or PNG encoding).
    #[error("image codec failed: {0}")]
    Image(#[from] image::ImageError),
    /// Zstd compression failed.
    #[error("zstd compression failed: {0}")]
    Zstd(std::io::Error),
    /// Zlib compression failed.
    #[error("zlib compression failed: {0}")]
    Zlib(std::io::Error),
    /// Lossy WebP encoding failed.
    #[error("WebP encoding failed: {0}")]
    Webp(String),
}
