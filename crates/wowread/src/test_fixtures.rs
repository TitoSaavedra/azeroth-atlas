//! Synthetic binary builders and seeded property tools shared by the unit tests of the readers.
//!
//! Everything is built in memory; no game file is ever read.

use std::panic::{AssertUnwindSafe, catch_unwind};

/// Size in bytes of the `MD20` header the builder writes.
const MD20_HEADER_SIZE: usize = 0xF0;

/// Size in bytes of the `MOGP` header.
const MOGP_HEADER_LEN: usize = 68;

/// Frames a top-level chunk the way WDT and ADT files do: the ID reversed on disk, then a `u32` size.
///
/// # Arguments
///
/// * `id` - Readable four-character ID, for example `"MODF"`.
/// * `payload` - The chunk payload.
///
/// # Returns
///
/// The header and the payload.
pub(crate) fn chunk(id: &str, payload: &[u8]) -> Vec<u8> {
    assert_eq!(id.len(), 4, "a chunk ID has four characters");
    let reversed: Vec<u8> = id.bytes().rev().collect();
    let mut out = reversed;
    out.extend_from_slice(&u32::try_from(payload.len()).unwrap().to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// Frames a chunk of a modern M2 file: the ID in forward order, then a `u32` size.
///
/// # Arguments
///
/// * `id` - Four-character ID, for example `"SFID"`.
/// * `payload` - The chunk payload.
///
/// # Returns
///
/// The header and the payload.
pub(crate) fn forward_chunk(id: &str, payload: &[u8]) -> Vec<u8> {
    assert_eq!(id.len(), 4, "a chunk ID has four characters");
    let mut out = id.as_bytes().to_vec();
    out.extend_from_slice(&u32::try_from(payload.len()).unwrap().to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// Little-endian byte writer.
#[derive(Debug, Default)]
pub(crate) struct LeWriter {
    bytes: Vec<u8>,
}

impl LeWriter {
    /// Starts an empty buffer.
    ///
    /// # Returns
    ///
    /// The writer.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Appends one byte.
    ///
    /// # Arguments
    ///
    /// * `value` - The byte.
    ///
    /// # Returns
    ///
    /// The writer, for chaining.
    #[allow(
        dead_code,
        reason = "used by the collision-wmo and collision-adt-terrain fixtures"
    )]
    pub(crate) fn u8(mut self, value: u8) -> Self {
        self.bytes.push(value);
        self
    }

    /// Appends a `u16`.
    ///
    /// # Arguments
    ///
    /// * `value` - The value.
    ///
    /// # Returns
    ///
    /// The writer, for chaining.
    pub(crate) fn u16(mut self, value: u16) -> Self {
        self.bytes.extend_from_slice(&value.to_le_bytes());
        self
    }

    /// Appends a `u32`.
    ///
    /// # Arguments
    ///
    /// * `value` - The value.
    ///
    /// # Returns
    ///
    /// The writer, for chaining.
    pub(crate) fn u32(mut self, value: u32) -> Self {
        self.bytes.extend_from_slice(&value.to_le_bytes());
        self
    }

    /// Appends an `f32`.
    ///
    /// # Arguments
    ///
    /// * `value` - The value.
    ///
    /// # Returns
    ///
    /// The writer, for chaining.
    pub(crate) fn f32(mut self, value: f32) -> Self {
        self.bytes.extend_from_slice(&value.to_le_bytes());
        self
    }

    /// Appends three `f32` values.
    ///
    /// # Arguments
    ///
    /// * `value` - The three components.
    ///
    /// # Returns
    ///
    /// The writer, for chaining.
    pub(crate) fn vec3(self, value: [f32; 3]) -> Self {
        self.f32(value[0]).f32(value[1]).f32(value[2])
    }

    /// Ends the buffer.
    ///
    /// # Returns
    ///
    /// The written bytes.
    pub(crate) fn finish(self) -> Vec<u8> {
        self.bytes
    }
}

/// Fields of one 64-byte `MODF` record.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ModfSpec {
    /// `FileDataID` or `MWID` index.
    pub(crate) name_id: u32,
    /// Placement identifier.
    pub(crate) unique_id: u32,
    /// Position `(east, up, south)`.
    pub(crate) position: [f32; 3],
    /// Euler rotation in degrees.
    pub(crate) rotation: [f32; 3],
    /// AABB minimum.
    pub(crate) bounds_min: [f32; 3],
    /// AABB maximum.
    pub(crate) bounds_max: [f32; 3],
    /// Record flags.
    pub(crate) flags: u16,
    /// Doodad set index.
    pub(crate) doodad_set: u16,
    /// Name set index.
    pub(crate) name_set: u16,
    /// Stored scale.
    pub(crate) raw_scale: u16,
}

impl Default for ModfSpec {
    /// Builds a `FileDataID` record with scale 1024 and a unit AABB.
    ///
    /// # Returns
    ///
    /// The default record spec.
    fn default() -> Self {
        Self {
            name_id: 0,
            unique_id: 0,
            position: [0.0; 3],
            rotation: [0.0; 3],
            bounds_min: [0.0; 3],
            bounds_max: [1.0; 3],
            flags: 0x0008,
            doodad_set: 0,
            name_set: 0,
            raw_scale: 1024,
        }
    }
}

/// Packs one 64-byte `MODF` record.
///
/// # Arguments
///
/// * `spec` - The record fields.
///
/// # Returns
///
/// The 64 bytes.
pub(crate) fn modf_record(spec: &ModfSpec) -> Vec<u8> {
    LeWriter::new()
        .u32(spec.name_id)
        .u32(spec.unique_id)
        .vec3(spec.position)
        .vec3(spec.rotation)
        .vec3(spec.bounds_min)
        .vec3(spec.bounds_max)
        .u16(spec.flags)
        .u16(spec.doodad_set)
        .u16(spec.name_set)
        .u16(spec.raw_scale)
        .finish()
}

/// Fields of one 36-byte `MDDF` record.
#[derive(Debug, Clone, Copy)]
pub(crate) struct MddfSpec {
    /// `FileDataID` or `MMID` index.
    pub(crate) name_id: u32,
    /// Placement identifier.
    pub(crate) unique_id: u32,
    /// Position `(east, up, south)`.
    pub(crate) position: [f32; 3],
    /// Euler rotation in degrees.
    pub(crate) rotation: [f32; 3],
    /// Stored scale.
    pub(crate) raw_scale: u16,
    /// Record flags.
    pub(crate) flags: u16,
}

impl Default for MddfSpec {
    /// Builds a `FileDataID` record with scale 1024.
    ///
    /// # Returns
    ///
    /// The default record spec.
    fn default() -> Self {
        Self {
            name_id: 0,
            unique_id: 0,
            position: [0.0; 3],
            rotation: [0.0; 3],
            raw_scale: 1024,
            flags: 0x0040,
        }
    }
}

/// Packs one 36-byte `MDDF` record.
///
/// # Arguments
///
/// * `spec` - The record fields.
///
/// # Returns
///
/// The 36 bytes.
pub(crate) fn mddf_record(spec: &MddfSpec) -> Vec<u8> {
    LeWriter::new()
        .u32(spec.name_id)
        .u32(spec.unique_id)
        .vec3(spec.position)
        .vec3(spec.rotation)
        .u16(spec.raw_scale)
        .u16(spec.flags)
        .finish()
}

/// Assembles an `_obj0.adt` file: `MVER` 18, then each non-empty payload as its chunk.
///
/// # Arguments
///
/// * `modf` - Concatenated `MODF` records.
/// * `mddf` - Concatenated `MDDF` records.
/// * `mwmo` - The `MWMO` string table.
/// * `mwid` - The `MWID` offsets.
/// * `mmdx` - The `MMDX` string table.
/// * `mmid` - The `MMID` offsets.
///
/// # Returns
///
/// The file bytes. A chunk whose payload is empty is left out.
#[allow(
    clippy::similar_names,
    reason = "the parameters are named after the chunk IDs"
)]
pub(crate) fn obj0(
    modf: &[u8],
    mddf: &[u8],
    mwmo: &[u8],
    mwid: &[u8],
    mmdx: &[u8],
    mmid: &[u8],
) -> Vec<u8> {
    let mut out = chunk("MVER", &18u32.to_le_bytes());
    let parts: [(&str, &[u8]); 6] = [
        ("MWMO", mwmo),
        ("MWID", mwid),
        ("MMDX", mmdx),
        ("MMID", mmid),
        ("MODF", modf),
        ("MDDF", mddf),
    ];
    for (id, payload) in parts {
        if !payload.is_empty() {
            out.extend_from_slice(&chunk(id, payload));
        }
    }
    out
}

/// Assembles a WMO root file: `MVER` 17, then each non-empty payload as its chunk.
///
/// # Arguments
///
/// * `mohd` - The `MOHD` payload.
/// * `mogi` - The `MOGI` payload.
/// * `gfid` - The `GFID` payload.
/// * `mogn` - The `MOGN` payload.
/// * `mods` - The `MODS` payload.
/// * `modd` - The `MODD` payload.
/// * `modi_or_modn` - One complete, already framed `MODI` or `MODN` chunk; empty for none.
///
/// # Returns
///
/// The file bytes.
#[allow(dead_code, reason = "used by collision-reader-ports")]
#[allow(
    clippy::similar_names,
    reason = "the parameters are named after the chunk IDs"
)]
pub(crate) fn wmo_root(
    mohd: &[u8],
    mogi: &[u8],
    gfid: &[u8],
    mogn: &[u8],
    mods: &[u8],
    modd: &[u8],
    modi_or_modn: &[u8],
) -> Vec<u8> {
    let mut out = chunk("MVER", &LeWriter::new().u32(17).finish());
    let parts: [(&str, &[u8]); 6] = [
        ("MOHD", mohd),
        ("MOGI", mogi),
        ("GFID", gfid),
        ("MOGN", mogn),
        ("MODS", mods),
        ("MODD", modd),
    ];
    for (id, payload) in parts {
        if !payload.is_empty() {
            out.extend_from_slice(&chunk(id, payload));
        }
    }
    out.extend_from_slice(modi_or_modn);
    out
}

/// Assembles a WMO group file: `MVER` 17 and a `MOGP` chunk.
///
/// # Arguments
///
/// * `mogp_header` - The 68-byte `MOGP` header.
/// * `subchunks` - The framed subchunks that follow the header.
///
/// # Returns
///
/// The file bytes.
#[allow(dead_code, reason = "used by collision-reader-ports")]
pub(crate) fn wmo_group(mogp_header: &[u8], subchunks: &[u8]) -> Vec<u8> {
    assert_eq!(
        mogp_header.len(),
        MOGP_HEADER_LEN,
        "the MOGP header is 68 bytes"
    );
    let mut payload = mogp_header.to_vec();
    payload.extend_from_slice(subchunks);
    let mut out = chunk("MVER", &LeWriter::new().u32(17).finish());
    out.extend_from_slice(&chunk("MOGP", &payload));
    out
}

/// Wraps an `MD20` block in an `MD21` chunk (forward ID).
///
/// # Arguments
///
/// * `md20` - The `MD20` bytes.
///
/// # Returns
///
/// The chunk.
pub(crate) fn md21(md20: &[u8]) -> Vec<u8> {
    forward_chunk("MD21", md20)
}

/// Builds an `MD20` block: header, vertex buffer, texture lookup and materials.
///
/// # Arguments
///
/// * `vertices` - `(position, uv1)` of each vertex.
/// * `tex_lookup` - The texture combo lookup.
/// * `bounding_box` - `(min x, min y, min z, max x, max y, max z)`.
/// * `materials` - `(flags, blending_mode)` of each material.
///
/// # Returns
///
/// The `0xF0`-byte header followed by the arrays.
pub(crate) fn md20(
    vertices: &[([f32; 3], [f32; 2])],
    tex_lookup: &[u16],
    bounding_box: [f32; 6],
    materials: &[(u16, u16)],
) -> Vec<u8> {
    let mut vertex_bytes = Vec::new();
    for (position, uv) in vertices {
        let mut record = LeWriter::new().vec3(*position).finish();
        record.resize(32, 0);
        record.extend_from_slice(&LeWriter::new().f32(uv[0]).f32(uv[1]).finish());
        record.resize(48, 0);
        vertex_bytes.extend_from_slice(&record);
    }
    let lookup_bytes: Vec<u8> = tex_lookup
        .iter()
        .flat_map(|index| index.to_le_bytes())
        .collect();
    let material_bytes: Vec<u8> = materials
        .iter()
        .flat_map(|(flags, blend)| LeWriter::new().u16(*flags).u16(*blend).finish())
        .collect();

    let vertices_at = MD20_HEADER_SIZE;
    let lookup_at = vertices_at + vertex_bytes.len();
    let materials_at = lookup_at + lookup_bytes.len();
    let to_u32 = |value: usize| u32::try_from(value).unwrap();

    let mut header = vec![0u8; MD20_HEADER_SIZE];
    header[0..4].copy_from_slice(b"MD20");
    header[0x04..0x08].copy_from_slice(&274u32.to_le_bytes());
    let arrays = [
        (0x3C, vertices.len(), vertices_at),
        (0x70, materials.len(), materials_at),
        (0x80, tex_lookup.len(), lookup_at),
    ];
    for (at, count, offset) in arrays {
        let stored_offset = if count == 0 { 0 } else { offset };
        header[at..at + 4].copy_from_slice(&to_u32(count).to_le_bytes());
        header[at + 4..at + 8].copy_from_slice(&to_u32(stored_offset).to_le_bytes());
    }
    for (index, value) in bounding_box.iter().enumerate() {
        let at = 0xA0 + index * 4;
        header[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }
    header.extend_from_slice(&vertex_bytes);
    header.extend_from_slice(&lookup_bytes);
    header.extend_from_slice(&material_bytes);
    header
}

/// Seeded `xorshift64` generator for repeatable property tests.
#[derive(Debug, Clone)]
pub(crate) struct Xorshift64 {
    state: u64,
}

impl Xorshift64 {
    /// Starts a generator.
    ///
    /// # Arguments
    ///
    /// * `seed` - The seed; the same seed always gives the same sequence.
    ///
    /// # Returns
    ///
    /// The generator.
    pub(crate) fn new(seed: u64) -> Self {
        // A zero state would stay zero, so the seed is mixed with a constant.
        Self {
            state: (seed ^ 0x9E37_79B9_7F4A_7C15) | 1,
        }
    }

    /// Draws the next 64 random bits.
    ///
    /// # Returns
    ///
    /// The value.
    pub(crate) fn next_u64(&mut self) -> u64 {
        let mut value = self.state;
        value ^= value << 13;
        value ^= value >> 7;
        value ^= value << 17;
        self.state = value;
        value
    }

    /// Draws a float in `[0, 1)`.
    ///
    /// # Returns
    ///
    /// The value.
    #[allow(
        dead_code,
        reason = "used by the collision-wmo and collision-m2 property tests"
    )]
    pub(crate) fn next_f64(&mut self) -> f64 {
        let high_bits = u32::try_from(self.next_u64() >> 32).unwrap();
        f64::from(high_bits) / 4_294_967_296.0
    }

    /// Draws an integer in `[0, bound)`.
    ///
    /// # Arguments
    ///
    /// * `bound` - Exclusive upper bound; must be above zero.
    ///
    /// # Returns
    ///
    /// The value.
    pub(crate) fn below(&mut self, bound: usize) -> usize {
        assert!(bound > 0, "bound must be above zero");
        let draw = self.next_u64() % bound as u64;
        usize::try_from(draw).unwrap()
    }
}

/// Damages a valid file in one random way: truncation, one flipped byte, or a rewritten `u32` field.
///
/// # Arguments
///
/// * `valid` - The valid bytes.
/// * `rng` - The generator that picks the damage.
///
/// # Returns
///
/// The damaged copy. An empty input stays empty.
pub(crate) fn mutate(valid: &[u8], rng: &mut Xorshift64) -> Vec<u8> {
    if valid.is_empty() {
        return Vec::new();
    }
    let mut out = valid.to_vec();
    match rng.below(3) {
        0 => out.truncate(rng.below(valid.len() + 1)),
        1 => {
            let at = rng.below(valid.len());
            out[at] ^= 1 << rng.below(8);
        }
        _ => {
            if valid.len() >= 4 {
                let at = rng.below(valid.len() - 3);
                let candidates = [
                    0,
                    u32::MAX,
                    u32::try_from(valid.len()).unwrap(),
                    u32::try_from(rng.next_u64() & 0xFFFF_FFFF).unwrap(),
                ];
                let value = candidates[rng.below(candidates.len())];
                out[at..at + 4].copy_from_slice(&value.to_le_bytes());
            }
        }
    }
    out
}

/// Runs a parser on many damaged copies of a valid file and fails when it panics.
///
/// # Arguments
///
/// * `name` - Parser name for the failure message.
/// * `seed` - Seed of the generator.
/// * `cases` - Number of damaged copies.
/// * `valid` - The valid bytes to damage.
/// * `parser` - The parser under test; `Ok` and `Err` are both fine.
///
/// # Panics
///
/// Panics with `name`, the seed and the case index when the parser panics.
pub(crate) fn assert_never_panics<T, E>(
    name: &str,
    seed: u64,
    cases: u32,
    valid: &[u8],
    parser: impl Fn(&[u8]) -> Result<T, E>,
) {
    let mut rng = Xorshift64::new(seed);
    for case in 0..cases {
        let input = mutate(valid, &mut rng);
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            let _ = parser(&input);
        }));
        assert!(
            outcome.is_ok(),
            "{name} panicked (seed {seed}, case {case})"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::assert_never_panics;

    #[test]
    #[should_panic(expected = "always_panics panicked (seed 7, case 0)")]
    fn a_panicking_parser_fails_with_its_name_seed_and_case() {
        assert_never_panics("always_panics", 7, 1, b"x", |_| -> Result<(), ()> {
            panic!("parser bug")
        });
    }

    #[test]
    fn a_parser_that_errors_without_panicking_passes() {
        assert_never_panics("always_errors", 7, 8, b"abcdef", |_| -> Result<(), ()> {
            Err(())
        });
    }
}
