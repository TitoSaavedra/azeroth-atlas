//! M2 collision reader: the collision vertices and triangle indices of an `MD20` model.
//!
//! The reader looks only at the collision arrays of the `MD20` header (`0xBC..0xF0`) and never at the visual vertices or
//! the `.skin` files. Offsets are relative to the start of the `MD20` block, whether it is wrapped in an `MD21` chunk or
//! stands alone.

use crate::bytes::{bytes_at, le_f32_at, le_u16_at};
use crate::error::{Result, WowReadError, format_error, le_u32_at};
use crate::limits::ParseLimits;
use crate::m2::md20_block;

/// Smallest `MD20` header that holds every collision field.
const COLLISION_HEADER_SIZE: usize = 0xF0;

/// Offset of the collision box minimum.
const COLLISION_BOX_AT: usize = 0xBC;

/// Offset of the collision index count; the array offset follows it.
const INDEX_COUNT_AT: usize = 0xD8;

/// Offset of the collision position count; the array offset follows it.
const POSITION_COUNT_AT: usize = 0xE0;

/// Offset of the collision normal count; the array offset follows it.
const NORMAL_COUNT_AT: usize = 0xE8;

/// Shortest stored face normal that is trusted to orient a triangle.
const MIN_NORMAL_LENGTH: f64 = 0.5;

/// Collision geometry of one M2 model, in model-local space.
#[derive(Debug, Clone, PartialEq)]
pub struct M2Collision {
    /// Model-local positions, z up, yards.
    pub positions: Vec<[f32; 3]>,
    /// Triangles as stored, each with three indices into `positions` (`u16` indices widened).
    pub triangles: Vec<[u32; 3]>,
    /// The stored face normal of each triangle, one per entry of `triangles`.
    pub face_normals: Vec<[f32; 3]>,
    /// The collision box `(min, max)` in model-local space.
    pub collision_box: ([f32; 3], [f32; 3]),
}

/// Reads one array descriptor `(count, offset)` stored as two consecutive `u32` values.
fn read_descriptor(md20: &[u8], at: usize) -> Result<(u32, usize)> {
    let count = le_u32_at(md20, at)?;
    let offset = le_u32_at(md20, at + 4)? as usize;
    Ok((count, offset))
}

/// Cuts the bytes of an array of `count` elements of `element_size` bytes out of the block.
fn array_bytes<'a>(
    md20: &'a [u8],
    count: u32,
    offset: usize,
    element_size: usize,
    name: &str,
) -> Result<&'a [u8]> {
    let length = (count as usize)
        .checked_mul(element_size)
        .ok_or_else(|| format_error(format!("M2 collision {name} array is too large")))?;
    bytes_at(md20, offset, length).map_err(|_| {
        format_error(format!(
            "M2 collision {name} array of {count} entries at offset {offset} runs past the MD20 block of {} bytes",
            md20.len()
        ))
    })
}

/// Reads `count` little-endian vectors of three `f32` values.
fn read_vec3_array(bytes: &[u8]) -> Result<Vec<[f32; 3]>> {
    let mut out = Vec::with_capacity(bytes.len() / 12);
    for at in (0..bytes.len()).step_by(12) {
        out.push([
            le_f32_at(bytes, at)?,
            le_f32_at(bytes, at + 4)?,
            le_f32_at(bytes, at + 8)?,
        ]);
    }
    Ok(out)
}

/// Reads the collision geometry of an M2 model.
///
/// Reads `MD20` inside an `MD21` chunk, or a bare `MD20`. The collision box sits at `0xBC`, the indices at `0xD8`, the
/// positions at `0xE0` and the face normals at `0xE8`; every array is `(count, offset)` relative to the `MD20` block.
/// Visual skins and visual vertices are never read.
///
/// # Arguments
///
/// * `m2` - Raw bytes of the `.m2` file.
/// * `limits` - Bounds checked before anything is allocated; `max_m2_collision_indices` caps the index count.
///
/// # Returns
///
/// `Ok(None)` when the model has no collision triangles, else the geometry.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when `MD20` is missing, the header is shorter than `0xF0` bytes, an array lies
/// outside the block, the index count is not a multiple of 3, an index is not below the position count or the normal
/// count differs from the triangle count. Returns [`WowReadError::LimitExceeded`] when the index count is above
/// `limits.max_m2_collision_indices`.
pub fn parse_m2_collision(m2: &[u8], limits: &ParseLimits) -> Result<Option<M2Collision>> {
    let md20 = md20_block(m2)?;
    if md20.get(..4) != Some(b"MD20".as_slice()) {
        return Err(format_error("M2 collision block does not start with MD20"));
    }
    if md20.len() < COLLISION_HEADER_SIZE {
        return Err(format_error(format!(
            "MD20 header is {} bytes, expected at least {COLLISION_HEADER_SIZE}",
            md20.len()
        )));
    }

    let (index_count, index_offset) = read_descriptor(md20, INDEX_COUNT_AT)?;
    if index_count > limits.max_m2_collision_indices {
        return Err(WowReadError::LimitExceeded {
            what: "m2 collision indices",
            value: u64::from(index_count),
            limit: u64::from(limits.max_m2_collision_indices),
        });
    }
    if index_count == 0 {
        return Ok(None);
    }
    if index_count % 3 != 0 {
        return Err(format_error(format!(
            "M2 collision index count {index_count} is not a multiple of 3"
        )));
    }
    let triangle_count = index_count / 3;

    let (position_count, position_offset) = read_descriptor(md20, POSITION_COUNT_AT)?;
    let (normal_count, normal_offset) = read_descriptor(md20, NORMAL_COUNT_AT)?;
    if normal_count != triangle_count {
        return Err(format_error(format!(
            "M2 collision has {normal_count} normals for {triangle_count} triangles"
        )));
    }

    let index_bytes = array_bytes(md20, index_count, index_offset, 2, "index")?;
    let position_bytes = array_bytes(md20, position_count, position_offset, 12, "position")?;
    let normal_bytes = array_bytes(md20, normal_count, normal_offset, 12, "normal")?;

    let mut triangles = Vec::with_capacity(triangle_count as usize);
    for triangle in 0..triangle_count as usize {
        let mut corners = [0u32; 3];
        for (corner, slot) in corners.iter_mut().enumerate() {
            let index = u32::from(le_u16_at(index_bytes, (triangle * 3 + corner) * 2)?);
            if index >= position_count {
                return Err(format_error(format!(
                    "M2 collision index {index} is not below the {position_count} positions"
                )));
            }
            *slot = index;
        }
        triangles.push(corners);
    }

    let positions = read_vec3_array(position_bytes)?;
    let face_normals = read_vec3_array(normal_bytes)?;
    let collision_box = (
        [
            le_f32_at(md20, COLLISION_BOX_AT)?,
            le_f32_at(md20, COLLISION_BOX_AT + 4)?,
            le_f32_at(md20, COLLISION_BOX_AT + 8)?,
        ],
        [
            le_f32_at(md20, COLLISION_BOX_AT + 12)?,
            le_f32_at(md20, COLLISION_BOX_AT + 16)?,
            le_f32_at(md20, COLLISION_BOX_AT + 20)?,
        ],
    );
    Ok(Some(M2Collision {
        positions,
        triangles,
        face_normals,
        collision_box,
    }))
}

/// Gives `b - a` for two points, widened to `f64`.
fn difference(to: [f32; 3], from: [f32; 3]) -> [f64; 3] {
    [
        f64::from(to[0]) - f64::from(from[0]),
        f64::from(to[1]) - f64::from(from[1]),
        f64::from(to[2]) - f64::from(from[2]),
    ]
}

/// Gives the cross product of two vectors.
fn cross(left: [f64; 3], right: [f64; 3]) -> [f64; 3] {
    [
        left[1] * right[2] - left[2] * right[1],
        left[2] * right[0] - left[0] * right[2],
        left[0] * right[1] - left[1] * right[0],
    ]
}

/// Gives the dot product of two vectors.
fn dot(left: [f64; 3], right: [f64; 3]) -> f64 {
    left[0] * right[0] + left[1] * right[1] + left[2] * right[2]
}

impl M2Collision {
    /// Orients every triangle to agree with its stored face normal.
    ///
    /// A triangle `[a, b, c]` is flipped to `[a, c, b]` when `(b - a) x (c - a)` points against the stored normal. A
    /// stored normal shorter than 0.5 (or not finite), a degenerate triangle and a triangle without a stored normal or
    /// positions keep their stored order.
    ///
    /// # Returns
    ///
    /// The oriented triangles, in the stored order, and how many were flipped.
    #[must_use]
    pub fn oriented_triangles(&self) -> (Vec<[u32; 3]>, u32) {
        let mut flipped = 0u32;
        let mut oriented = Vec::with_capacity(self.triangles.len());
        for (index, triangle) in self.triangles.iter().enumerate() {
            let should_flip = self.disagrees_with_normal(index, *triangle);
            if should_flip {
                flipped = flipped.saturating_add(1);
                oriented.push([triangle[0], triangle[2], triangle[1]]);
            } else {
                oriented.push(*triangle);
            }
        }
        (oriented, flipped)
    }

    /// Tells whether a triangle's winding points against its stored face normal.
    fn disagrees_with_normal(&self, index: usize, triangle: [u32; 3]) -> bool {
        let Some(stored) = self.face_normals.get(index) else {
            return false;
        };
        let normal = [
            f64::from(stored[0]),
            f64::from(stored[1]),
            f64::from(stored[2]),
        ];
        let length = dot(normal, normal).sqrt();
        let is_trusted = length.is_finite() && length >= MIN_NORMAL_LENGTH;
        if !is_trusted {
            return false;
        }
        let corner = |slot: usize| self.positions.get(triangle[slot] as usize).copied();
        let (Some(first), Some(second), Some(third)) = (corner(0), corner(1), corner(2)) else {
            return false;
        };
        let geometric = cross(difference(second, first), difference(third, first));
        dot(geometric, normal) < 0.0
    }
}

#[cfg(test)]
mod tests {
    use super::{M2Collision, parse_m2_collision};
    use crate::WowReadError;
    use crate::limits::ParseLimits;
    use crate::test_fixtures::{LeWriter, assert_never_panics, md21};

    const HEADER_SIZE: usize = 0xF0;

    fn box_positions() -> Vec<[f32; 3]> {
        vec![
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ]
    }

    /// Builds an `MD20` block with the given collision arrays and box.
    fn md20_with_collision(
        positions: &[[f32; 3]],
        indices: &[u16],
        normals: &[[f32; 3]],
        collision_box: ([f32; 3], [f32; 3]),
    ) -> Vec<u8> {
        let mut index_bytes = Vec::new();
        for index in indices {
            index_bytes.extend_from_slice(&index.to_le_bytes());
        }
        let mut position_bytes = Vec::new();
        for position in positions {
            position_bytes.extend_from_slice(&LeWriter::new().vec3(*position).finish());
        }
        let mut normal_bytes = Vec::new();
        for normal in normals {
            normal_bytes.extend_from_slice(&LeWriter::new().vec3(*normal).finish());
        }
        let indices_at = HEADER_SIZE;
        let positions_at = indices_at + index_bytes.len();
        let normals_at = positions_at + position_bytes.len();

        let mut block = vec![0u8; HEADER_SIZE];
        block[0..4].copy_from_slice(b"MD20");
        block[0x04..0x08].copy_from_slice(&274u32.to_le_bytes());
        let to_u32 = |value: usize| u32::try_from(value).unwrap();
        let descriptors = [
            (0xD8, indices.len(), indices_at),
            (0xE0, positions.len(), positions_at),
            (0xE8, normals.len(), normals_at),
        ];
        for (at, count, offset) in descriptors {
            block[at..at + 4].copy_from_slice(&to_u32(count).to_le_bytes());
            block[at + 4..at + 8].copy_from_slice(&to_u32(offset).to_le_bytes());
        }
        let box_values = [
            collision_box.0[0],
            collision_box.0[1],
            collision_box.0[2],
            collision_box.1[0],
            collision_box.1[1],
            collision_box.1[2],
        ];
        for (slot, value) in box_values.iter().enumerate() {
            let at = 0xBC + slot * 4;
            block[at..at + 4].copy_from_slice(&value.to_le_bytes());
        }
        block.extend_from_slice(&index_bytes);
        block.extend_from_slice(&position_bytes);
        block.extend_from_slice(&normal_bytes);
        block
    }

    fn box_face() -> Vec<u8> {
        md20_with_collision(
            &box_positions(),
            &[0, 1, 2, 0, 2, 3],
            &[[0.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
            ([0.0, 0.0, 0.0], [1.0, 1.0, 0.5]),
        )
    }

    fn patch_u32(bytes: &mut [u8], at: usize, value: u32) {
        bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn assert_format_error(bytes: &[u8]) {
        let outcome = parse_m2_collision(bytes, &ParseLimits::default());
        assert!(
            matches!(outcome, Err(WowReadError::Format(_))),
            "expected a format error, got {outcome:?}"
        );
    }

    #[test]
    fn an_md21_with_a_box_face_reads_arrays_and_box() {
        let file = md21(&box_face());
        let model = parse_m2_collision(&file, &ParseLimits::default())
            .unwrap()
            .unwrap();
        assert_eq!(model.positions, box_positions());
        assert_eq!(model.triangles, vec![[0, 1, 2], [0, 2, 3]]);
        assert_eq!(model.face_normals, vec![[0.0, 0.0, 1.0], [0.0, 0.0, 1.0]]);
        assert_eq!(model.collision_box, ([0.0, 0.0, 0.0], [1.0, 1.0, 0.5]));
    }

    #[test]
    fn a_bare_md20_gives_the_same_result_as_an_md21() {
        let bare = parse_m2_collision(&box_face(), &ParseLimits::default()).unwrap();
        let wrapped = parse_m2_collision(&md21(&box_face()), &ParseLimits::default()).unwrap();
        assert!(bare.is_some());
        assert_eq!(bare, wrapped);
    }

    #[test]
    fn zero_triangles_give_none() {
        let empty = md20_with_collision(&[], &[], &[], ([0.0; 3], [0.0; 3]));
        assert_eq!(empty.len(), HEADER_SIZE);
        let outcome = parse_m2_collision(&empty, &ParseLimits::default()).unwrap();
        assert_eq!(outcome, None);
        let with_positions = md20_with_collision(&box_positions(), &[], &[], ([0.0; 3], [0.0; 3]));
        let outcome = parse_m2_collision(&with_positions, &ParseLimits::default()).unwrap();
        assert_eq!(outcome, None);
    }

    #[test]
    fn a_header_of_exactly_0xf0_bytes_is_accepted_and_0xef_is_rejected() {
        let mut header = md20_with_collision(&[], &[], &[], ([0.0; 3], [0.0; 3]));
        assert!(parse_m2_collision(&header, &ParseLimits::default()).is_ok());
        header.truncate(HEADER_SIZE - 1);
        assert_format_error(&header);
    }

    #[test]
    fn an_index_past_the_positions_is_a_format_error() {
        let bad = md20_with_collision(
            &box_positions(),
            &[0, 1, 4],
            &[[0.0, 0.0, 1.0]],
            ([0.0; 3], [1.0; 3]),
        );
        assert_format_error(&bad);
        let last_valid = md20_with_collision(
            &box_positions(),
            &[0, 1, 3],
            &[[0.0, 0.0, 1.0]],
            ([0.0; 3], [1.0; 3]),
        );
        assert!(
            parse_m2_collision(&last_valid, &ParseLimits::default())
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn a_normal_count_mismatch_is_a_format_error() {
        let mut bad = box_face();
        patch_u32(&mut bad, 0xE8, 1);
        assert_format_error(&bad);
    }

    #[test]
    fn an_index_count_that_is_not_a_multiple_of_3_is_a_format_error() {
        let mut bad = box_face();
        patch_u32(&mut bad, 0xD8, 5);
        assert_format_error(&bad);
    }

    #[test]
    fn an_array_past_the_block_is_a_format_error() {
        for descriptor in [0xD8, 0xE0, 0xE8] {
            let mut bad = box_face();
            let past_the_end = u32::try_from(bad.len() - 1).unwrap();
            patch_u32(&mut bad, descriptor + 4, past_the_end);
            assert_format_error(&bad);
        }
        let mut huge_positions = box_face();
        patch_u32(&mut huge_positions, 0xE0, u32::MAX);
        assert_format_error(&huge_positions);
    }

    #[test]
    fn a_block_without_the_md20_magic_is_a_format_error() {
        let mut bad = box_face();
        bad[0..4].copy_from_slice(b"XXXX");
        assert_format_error(&bad);
        let mut wrapped = md21(&box_face());
        wrapped[8..12].copy_from_slice(b"XXXX");
        assert_format_error(&wrapped);
        assert_format_error(b"MD");
    }

    #[test]
    fn an_index_count_above_the_limit_fails_with_limit_exceeded() {
        let limits = ParseLimits {
            max_m2_collision_indices: 5,
            ..ParseLimits::default()
        };
        let outcome = parse_m2_collision(&box_face(), &limits);
        assert!(matches!(
            outcome,
            Err(WowReadError::LimitExceeded {
                value: 6,
                limit: 5,
                ..
            })
        ));
        let at_the_limit = ParseLimits {
            max_m2_collision_indices: 6,
            ..ParseLimits::default()
        };
        assert!(
            parse_m2_collision(&box_face(), &at_the_limit)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn a_huge_declared_index_count_fails_on_the_limit_before_allocating() {
        let mut bad = box_face();
        patch_u32(&mut bad, 0xD8, u32::MAX);
        let outcome = parse_m2_collision(&bad, &ParseLimits::default());
        assert!(matches!(outcome, Err(WowReadError::LimitExceeded { .. })));
    }

    fn clockwise_model() -> M2Collision {
        M2Collision {
            positions: box_positions(),
            triangles: vec![[0, 1, 2], [0, 2, 1]],
            face_normals: vec![[0.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
            collision_box: ([0.0; 3], [1.0; 3]),
        }
    }

    #[test]
    fn a_triangle_stored_clockwise_against_its_normal_is_flipped_and_counted() {
        let (oriented, flipped) = clockwise_model().oriented_triangles();
        assert_eq!(oriented, vec![[0, 1, 2], [0, 1, 2]]);
        assert_eq!(flipped, 1);
    }

    #[test]
    fn triangles_that_agree_with_their_normals_are_kept() {
        let mut model = clockwise_model();
        model.triangles = vec![[0, 1, 2], [0, 2, 3]];
        let (oriented, flipped) = model.oriented_triangles();
        assert_eq!(oriented, vec![[0, 1, 2], [0, 2, 3]]);
        assert_eq!(flipped, 0);
    }

    #[test]
    fn a_normal_shorter_than_half_keeps_the_stored_order() {
        let mut model = clockwise_model();
        model.face_normals = vec![[0.0, 0.0, 0.49], [0.0, 0.0, 0.0]];
        let (oriented, flipped) = model.oriented_triangles();
        assert_eq!(oriented, model.triangles);
        assert_eq!(flipped, 0);
        model.face_normals = vec![[0.0, 0.0, 0.5], [0.0, 0.0, 0.5]];
        let (_, flipped_at_the_boundary) = model.oriented_triangles();
        assert_eq!(flipped_at_the_boundary, 1);
    }

    #[test]
    fn a_non_finite_normal_or_a_missing_normal_keeps_the_stored_order() {
        let mut model = clockwise_model();
        model.face_normals = vec![[f32::NAN, 0.0, 1.0], [0.0, f32::NAN, 1.0]];
        let (oriented, flipped) = model.oriented_triangles();
        assert_eq!(oriented, model.triangles);
        assert_eq!(flipped, 0);
        model.face_normals = vec![[0.0, 0.0, 1.0]];
        let (oriented_without_second, flipped_without_second) = model.oriented_triangles();
        assert_eq!(oriented_without_second, model.triangles);
        assert_eq!(flipped_without_second, 0);
    }

    #[test]
    fn an_infinite_normal_keeps_the_stored_order() {
        for infinite in [f32::INFINITY, f32::NEG_INFINITY] {
            let mut model = clockwise_model();
            model.face_normals = vec![[0.0, 0.0, infinite], [0.0, 0.0, infinite]];
            let (oriented, flipped) = model.oriented_triangles();
            assert_eq!(oriented, model.triangles);
            assert_eq!(flipped, 0);
        }
    }

    #[test]
    fn the_public_model_type_is_debug_clone_and_comparable() {
        fn assert_derives<T: std::fmt::Debug + Clone + PartialEq>() {}
        assert_derives::<M2Collision>();
    }

    #[test]
    fn a_degenerate_triangle_keeps_the_stored_order() {
        let mut model = clockwise_model();
        model.triangles = vec![[0, 0, 1], [1, 1, 1]];
        let (oriented, flipped) = model.oriented_triangles();
        assert_eq!(oriented, model.triangles);
        assert_eq!(flipped, 0);
    }

    #[test]
    fn mutated_models_never_panic_the_reader() {
        let valid = md21(&box_face());
        assert_never_panics("parse_m2_collision", 0x4D32_C011, 10_000, &valid, |bytes| {
            parse_m2_collision(bytes, &ParseLimits::default())
        });
    }
}
