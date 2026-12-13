//! Raw-byte probes of the `collision-check` report: facts that the C1 parsers do not expose.
//!
//! Each probe is a pure function over the bytes of one file. A malformed file ends in an error (the framing is broken)
//! or in a counted skip (one record is unusable); no probe panics on any input.

use wowread::WowReadError;
use wowread::chunk::iter_chunks;
use wowread::wmo::{MOGP_HEADER_SIZE, MOHD_SIZE};

/// Size in bytes of an `MCNK` header, which precedes its sub-chunks.
pub const MCNK_HEADER_SIZE: usize = 128;

/// Offset of `nDoodadDefs` in the `MOHD` payload.
const MOHD_DOODAD_COUNT_OFFSET: usize = 20;

/// Result of the `MONR` probe over one WMO group (R10).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct NormalProbe {
    /// Faces whose normals could be compared.
    pub faces: u64,
    /// Faces whose geometric normal has a positive dot product with the mean of its three `MONR` normals.
    pub agreeing: u64,
    /// Faces left out: an index outside the vertex or normal list, or a zero-length normal.
    pub skipped: u64,
}

/// Result of the `MCLQ` probe over one root ADT (R18).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct McnkLiquidProbe {
    /// `MCNK` chunks walked.
    pub mcnk_chunks: u64,
    /// `MCNK` chunks with an `MCLQ` sub-chunk.
    pub with_mclq: u64,
}

/// Reads the little-endian `f32` triples of a payload.
///
/// # Arguments
///
/// * `payload` - A chunk payload of 12-byte vectors; a trailing partial vector is ignored.
///
/// # Returns
///
/// The vectors.
fn read_vectors(payload: &[u8]) -> Vec<[f32; 3]> {
    payload
        .chunks_exact(12)
        .map(|bytes| {
            let part = |at: usize| {
                f32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
            };
            [part(0), part(4), part(8)]
        })
        .collect()
}

/// Reads the face index triples of a `MOVI` (`u16`) or `MOVX` (`u32`) payload.
///
/// # Arguments
///
/// * `payload` - The index payload.
/// * `index_size` - Bytes per index, 2 or 4.
///
/// # Returns
///
/// The triples; trailing indices that do not fill a triple are ignored.
fn read_faces(payload: &[u8], index_size: usize) -> Vec<[usize; 3]> {
    let indices: Vec<usize> = payload
        .chunks_exact(index_size)
        .map(|bytes| {
            if index_size == 2 {
                usize::from(u16::from_le_bytes([bytes[0], bytes[1]]))
            } else {
                u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize
            }
        })
        .collect();
    indices
        .chunks_exact(3)
        .map(|triple| [triple[0], triple[1], triple[2]])
        .collect()
}

/// Compares every face's geometric normal with the mean of its three `MONR` normals.
///
/// # Arguments
///
/// * `group` - The bytes of one WMO group file.
///
/// # Returns
///
/// The face counts.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the chunk framing is broken (including a sub-chunk that runs past the end),
/// when there is no `MOGP`, when the `MOGP` is shorter than its header, or when `MOVT`, `MONR` or the indices are
/// missing.
pub fn probe_group_normals(group: &[u8]) -> Result<NormalProbe, WowReadError> {
    let top = iter_chunks(group)?;
    let mogp = top
        .iter()
        .find(|chunk| &chunk.id == b"MOGP")
        .ok_or_else(|| WowReadError::Format("WMO group file has no MOGP chunk".to_owned()))?;
    if mogp.payload.len() < MOGP_HEADER_SIZE {
        return Err(WowReadError::Format(format!(
            "MOGP chunk is {} bytes, expected at least {MOGP_HEADER_SIZE}",
            mogp.payload.len()
        )));
    }
    let subs = iter_chunks(&mogp.payload[MOGP_HEADER_SIZE..])?;
    let find = |id: &[u8; 4]| {
        subs.iter()
            .find(|chunk| &chunk.id == id)
            .map(|chunk| chunk.payload)
    };
    let missing = |name: &str| WowReadError::Format(format!("WMO group has no {name} chunk"));
    let vertices = read_vectors(find(b"MOVT").ok_or_else(|| missing("MOVT"))?);
    let normals = read_vectors(find(b"MONR").ok_or_else(|| missing("MONR"))?);
    let faces = match (find(b"MOVI"), find(b"MOVX")) {
        (Some(movi), _) => read_faces(movi, 2),
        (None, Some(movx)) => read_faces(movx, 4),
        (None, None) => return Err(missing("MOVI or MOVX")),
    };
    let mut probe = NormalProbe::default();
    for face in faces {
        match face_agreement(&vertices, &normals, face) {
            Some(true) => {
                probe.faces += 1;
                probe.agreeing += 1;
            }
            Some(false) => probe.faces += 1,
            None => probe.skipped += 1,
        }
    }
    Ok(probe)
}

/// Tells whether one face's geometric normal agrees with its stored normals.
///
/// # Arguments
///
/// * `vertices` - The group vertices.
/// * `normals` - The stored per-vertex normals.
/// * `face` - Vertex indices of the face.
///
/// # Returns
///
/// `Some(agrees)`, or `None` when an index is out of range or a normal has no length.
fn face_agreement(vertices: &[[f32; 3]], normals: &[[f32; 3]], face: [usize; 3]) -> Option<bool> {
    let corner = |slot: usize| vertices.get(face[slot]).map(|v| v.map(f64::from));
    let (a, b, c) = (corner(0)?, corner(1)?, corner(2)?);
    let mut mean = [0.0_f64; 3];
    for index in face {
        let normal = normals.get(index)?;
        for axis in 0..3 {
            mean[axis] += f64::from(normal[axis]);
        }
    }
    let first = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let second = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let geometric = [
        first[1] * second[2] - first[2] * second[1],
        first[2] * second[0] - first[0] * second[2],
        first[0] * second[1] - first[1] * second[0],
    ];
    let geometric_length = geometric.iter().map(|v| v * v).sum::<f64>().sqrt();
    let mean_length = mean.iter().map(|v| v * v).sum::<f64>().sqrt();
    let is_usable = geometric_length > 0.0 && mean_length > 0.0;
    let dot: f64 = geometric.iter().zip(&mean).map(|(g, m)| g * m).sum();
    is_usable.then_some(dot > 0.0)
}

/// Reads `nDoodadDefs` from the `MOHD` chunk of a WMO root file.
///
/// # Arguments
///
/// * `root` - The bytes of one WMO root file.
///
/// # Returns
///
/// The declared doodad definition count.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the chunk framing is broken, when there is no `MOHD`, or when it is shorter
/// than its 64-byte header.
pub fn probe_root_doodad_count(root: &[u8]) -> Result<u32, WowReadError> {
    let chunks = iter_chunks(root)?;
    let mohd = chunks
        .iter()
        .find(|chunk| &chunk.id == b"MOHD")
        .ok_or_else(|| WowReadError::Format("WMO root file has no MOHD chunk".to_owned()))?;
    if mohd.payload.len() < MOHD_SIZE {
        return Err(WowReadError::Format(format!(
            "MOHD chunk is {} bytes, expected at least {MOHD_SIZE}",
            mohd.payload.len()
        )));
    }
    let bytes = &mohd.payload[MOHD_DOODAD_COUNT_OFFSET..MOHD_DOODAD_COUNT_OFFSET + 4];
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Counts the `MCNK` chunks of a root ADT that hold an `MCLQ` sub-chunk.
///
/// # Arguments
///
/// * `adt` - The bytes of one root ADT.
///
/// # Returns
///
/// The counts.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the chunk framing is broken, when an `MCNK` is shorter than its 128-byte
/// header, or when one of its sub-chunks runs past the end of the `MCNK`.
pub fn probe_mclq_chunks(adt: &[u8]) -> Result<McnkLiquidProbe, WowReadError> {
    let mut probe = McnkLiquidProbe::default();
    for chunk in iter_chunks(adt)? {
        if &chunk.id != b"MCNK" {
            continue;
        }
        if chunk.payload.len() < MCNK_HEADER_SIZE {
            return Err(WowReadError::Format(format!(
                "MCNK chunk is {} bytes, expected at least {MCNK_HEADER_SIZE}",
                chunk.payload.len()
            )));
        }
        probe.mcnk_chunks += 1;
        let subs = iter_chunks(&chunk.payload[MCNK_HEADER_SIZE..])?;
        if subs.iter().any(|sub| &sub.id == b"MCLQ") {
            probe.with_mclq += 1;
        }
    }
    Ok(probe)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Frames a chunk: the id is stored reversed, the size is little-endian.
    fn chunk(id: &str, payload: &[u8]) -> Vec<u8> {
        let mut bytes: Vec<u8> = id.bytes().rev().collect();
        bytes.extend_from_slice(&u32::try_from(payload.len()).unwrap().to_le_bytes());
        bytes.extend_from_slice(payload);
        bytes
    }

    fn floats(values: &[f32]) -> Vec<u8> {
        values
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect()
    }

    /// A group with four vertices on the z = 0 plane, all normals up, and two faces: one counter-clockwise seen from
    /// above (geometric normal up) and one clockwise (geometric normal down).
    fn two_face_group() -> Vec<u8> {
        let vertices = floats(&[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0]);
        let normals = floats(&[0.0, 0.0, 1.0].repeat(4));
        let indices: Vec<u8> = [0u16, 1, 2, 0, 2, 1]
            .iter()
            .flat_map(|index| index.to_le_bytes())
            .collect();
        let mut body = vec![0u8; MOGP_HEADER_SIZE];
        body.extend(chunk("MOVT", &vertices));
        body.extend(chunk("MONR", &normals));
        body.extend(chunk("MOVI", &indices));
        chunk("MOGP", &body)
    }

    fn mohd(doodads: u32, length: usize) -> Vec<u8> {
        let mut payload = vec![0u8; length];
        payload[20..24].copy_from_slice(&doodads.to_le_bytes());
        chunk("MOHD", &payload)
    }

    fn mcnk(subs: &[Vec<u8>]) -> Vec<u8> {
        let mut payload = vec![0u8; MCNK_HEADER_SIZE];
        for sub in subs {
            payload.extend_from_slice(sub);
        }
        chunk("MCNK", &payload)
    }

    #[test]
    fn normals_agree_for_one_face_and_disagree_for_the_flipped_one() {
        let probe = probe_group_normals(&two_face_group()).unwrap();
        assert_eq!(
            probe,
            NormalProbe {
                faces: 2,
                agreeing: 1,
                skipped: 0
            }
        );
    }

    #[test]
    fn a_single_upward_face_agrees_with_upward_normals() {
        let vertices = floats(&[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]);
        let normals = floats(&[0.0, 0.0, 1.0].repeat(3));
        let indices: Vec<u8> = [0u16, 1, 2]
            .iter()
            .flat_map(|index| index.to_le_bytes())
            .collect();
        let mut body = vec![0u8; MOGP_HEADER_SIZE];
        body.extend(chunk("MOVT", &vertices));
        body.extend(chunk("MONR", &normals));
        body.extend(chunk("MOVI", &indices));
        let probe = probe_group_normals(&chunk("MOGP", &body)).unwrap();
        assert_eq!((probe.faces, probe.agreeing), (1, 1));
    }

    #[test]
    fn normals_skip_a_face_with_an_index_outside_the_vertices() {
        let vertices = floats(&[0.0; 9]);
        let normals = floats(&[0.0, 0.0, 1.0].repeat(3));
        let indices: Vec<u8> = [0u16, 1, 9]
            .iter()
            .flat_map(|index| index.to_le_bytes())
            .collect();
        let mut body = vec![0u8; MOGP_HEADER_SIZE];
        body.extend(chunk("MOVT", &vertices));
        body.extend(chunk("MONR", &normals));
        body.extend(chunk("MOVI", &indices));
        let probe = probe_group_normals(&chunk("MOGP", &body)).unwrap();
        assert_eq!((probe.faces, probe.skipped), (0, 1));
    }

    #[test]
    fn normals_reject_a_mogp_shorter_than_its_header() {
        let short = chunk("MOGP", &[0u8; MOGP_HEADER_SIZE - 1]);
        assert!(probe_group_normals(&short).is_err());
    }

    #[test]
    fn normals_reject_a_sub_chunk_that_runs_past_the_end() {
        let mut body = vec![0u8; MOGP_HEADER_SIZE];
        let mut movt = chunk("MOVT", &[0u8; 12]);
        movt[4..8].copy_from_slice(&1000u32.to_le_bytes());
        body.extend(movt);
        assert!(probe_group_normals(&chunk("MOGP", &body)).is_err());
    }

    #[test]
    fn normals_reject_empty_and_truncated_input() {
        assert!(probe_group_normals(&[]).is_err());
        assert!(probe_group_normals(&[1, 2, 3]).is_err());
    }

    #[test]
    fn doodad_count_is_read_from_the_mohd_payload() {
        let mut root = mohd(7, MOHD_SIZE);
        root.extend(chunk("MODD", &[0u8; 80]));
        assert_eq!(probe_root_doodad_count(&root).unwrap(), 7);
    }

    #[test]
    fn doodad_count_rejects_a_mohd_shorter_than_its_header() {
        let root = mohd(7, MOHD_SIZE - 1);
        assert!(probe_root_doodad_count(&root).is_err());
    }

    #[test]
    fn doodad_count_rejects_a_missing_mohd_and_an_overrunning_chunk() {
        assert!(probe_root_doodad_count(&chunk("MOGN", &[0u8; 4])).is_err());
        let mut root = mohd(1, MOHD_SIZE);
        root[4..8].copy_from_slice(&5000u32.to_le_bytes());
        assert!(probe_root_doodad_count(&root).is_err());
    }

    #[test]
    fn mclq_is_counted_per_mcnk() {
        let mut adt = mcnk(&[chunk("MCVT", &[0u8; 8]), chunk("MCLQ", &[0u8; 4])]);
        adt.extend(mcnk(&[chunk("MCVT", &[0u8; 8])]));
        let probe = probe_mclq_chunks(&adt).unwrap();
        assert_eq!(
            probe,
            McnkLiquidProbe {
                mcnk_chunks: 2,
                with_mclq: 1
            }
        );
    }

    #[test]
    fn mclq_rejects_an_mcnk_shorter_than_its_header() {
        let adt = chunk("MCNK", &[0u8; MCNK_HEADER_SIZE - 1]);
        assert!(probe_mclq_chunks(&adt).is_err());
    }

    #[test]
    fn mclq_rejects_a_sub_chunk_that_runs_past_the_end() {
        let mut sub = chunk("MCLQ", &[0u8; 4]);
        sub[4..8].copy_from_slice(&900u32.to_le_bytes());
        assert!(probe_mclq_chunks(&mcnk(&[sub])).is_err());
    }

    #[test]
    fn mclq_ignores_other_top_level_chunks() {
        let adt = chunk("MH2O", &[0u8; 16]);
        assert_eq!(probe_mclq_chunks(&adt).unwrap(), McnkLiquidProbe::default());
    }

    #[test]
    fn probes_survive_pseudo_random_bytes() {
        let mut state = 0x2545_F491_u32;
        for length in 0..200usize {
            let mut data = Vec::with_capacity(length);
            for _ in 0..length {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                data.push(state.to_le_bytes()[2]);
            }
            let _ = probe_group_normals(&data);
            let _ = probe_root_doodad_count(&data);
            let _ = probe_mclq_chunks(&data);
        }
    }
}
