//! World tiles: addressing, the minimap split and the pyramid composition.
//!
//! Zoom 8 holds one ADT as 2 x 2 tiles of 512 px. Each zoom level above merges 2 x 2 children. Tiles are addressed
//! as `world/<zoom>/<x>/<y>.<ext>`.

use image::RgbaImage;
use image::imageops::{FilterType, crop_imm, overlay, resize};

/// Side of one world tile, in pixels.
pub const TILE_SIZE: u32 = 512;
/// Lowest zoom level of the world pyramid.
pub const MIN_ZOOM: u32 = 0;
/// Highest zoom level of the world pyramid: 256 x 256 tiles over the world grid.
pub const MAX_ZOOM: u32 = 8;

/// Quadrant offsets of the four children of a tile, in row-major order: `(dx, dy, child column, child row)`.
pub type ChildSlot = (usize, usize, i32, i32);

/// Returns the parent of a tile one zoom level out.
///
/// # Arguments
///
/// * `x` - Tile column at the child zoom.
/// * `y` - Tile row at the child zoom.
///
/// # Returns
///
/// The parent as `(column, row)` at the zoom below.
#[must_use]
pub fn parent_of(x: i32, y: i32) -> (i32, i32) {
    (x.div_euclid(2), y.div_euclid(2))
}

/// Returns the four children of a tile.
///
/// # Arguments
///
/// * `x` - Tile column at the parent zoom.
/// * `y` - Tile row at the parent zoom.
///
/// # Returns
///
/// The four quadrants as [`ChildSlot`] values, row-major (`(0,0)`, `(1,0)`, `(0,1)`, `(1,1)`).
#[must_use]
pub fn children_of(x: i32, y: i32) -> [ChildSlot; 4] {
    [
        (0, 0, x * 2, y * 2),
        (1, 0, x * 2 + 1, y * 2),
        (0, 1, x * 2, y * 2 + 1),
        (1, 1, x * 2 + 1, y * 2 + 1),
    ]
}

/// Returns the path of one world tile relative to the tile volume root.
///
/// # Arguments
///
/// * `zoom` - Zoom level of the tile.
/// * `x` - Tile column.
/// * `y` - Tile row.
/// * `extension` - File extension without the dot, for example `webp` or `ktx2`.
///
/// # Returns
///
/// The relative path, with forward slashes.
#[must_use]
pub fn tile_relative_path(zoom: u32, x: i32, y: i32, extension: &str) -> String {
    format!("world/{zoom}/{x}/{y}.{extension}")
}

/// Brings one 512 px minimap texture up to the full-resolution ADT size and cuts it into the four zoom-8 tiles.
///
/// The minimap is upscaled to 1024 x 1024 with a Lanczos3 filter and cut into quadrants in the order
/// `(0,0)`, `(1,0)`, `(0,1)`, `(1,1)`.
///
/// # Arguments
///
/// * `minimap` - The decoded minimap texture, any size.
///
/// # Returns
///
/// The four tiles of 512 x 512 pixels, in quadrant order.
#[must_use]
pub fn split_minimap_adt(minimap: &RgbaImage) -> [RgbaImage; 4] {
    let full = resize(minimap, TILE_SIZE * 2, TILE_SIZE * 2, FilterType::Lanczos3);
    let quadrant = |dx: u32, dy: u32| {
        crop_imm(&full, dx * TILE_SIZE, dy * TILE_SIZE, TILE_SIZE, TILE_SIZE).to_image()
    };
    [
        quadrant(0, 0),
        quadrant(1, 0),
        quadrant(0, 1),
        quadrant(1, 1),
    ]
}

/// Composes one parent tile from its four children.
///
/// Each present child is resized to half the tile size and placed in its quadrant. A missing child stays transparent.
///
/// # Arguments
///
/// * `children` - The four children in quadrant order; `None` for a child that is absent.
///
/// # Returns
///
/// The parent tile of [`TILE_SIZE`] square pixels.
#[must_use]
pub fn compose_parent(children: &[Option<RgbaImage>; 4]) -> RgbaImage {
    let half = TILE_SIZE / 2;
    let mut parent = RgbaImage::new(TILE_SIZE, TILE_SIZE);
    for (index, child) in children.iter().enumerate() {
        let Some(child) = child else {
            continue;
        };
        let scaled = resize(child, half, half, FilterType::Lanczos3);
        let dx = i64::from(u32::try_from(index % 2).unwrap_or(0)) * i64::from(half);
        let dy = i64::from(u32::try_from(index / 2).unwrap_or(0)) * i64::from(half);
        overlay(&mut parent, &scaled, dx, dy);
    }
    parent
}
