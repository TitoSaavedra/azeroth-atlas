//! WMO collision reader: the root `MOGN`, `MODS`, `MODD`, `MODI` and `MODN` chunks, the group `MOVT`, `MOVX`, `MOVI`,
//! `MOPY`, `MPY2`, `MODR` and `MLIQ` chunks, the skip rule, the liquid presence and type rules and the doodad-set
//! selection.
//!
//! Every reader is pure: bytes in, values out. Placing groups and doodads in the world is the job of the callers.

use std::collections::BTreeSet;

use crate::bytes::{ChunkIter, bytes_at, le_f32_at, le_u16_at, read_c_string};
use crate::error::{Result, WowReadError, format_error, le_u32_at};
use crate::limits::ParseLimits;
use crate::wmo::{
    MLIQ_HEADER_SIZE, MOGI_ENTRY_SIZE, MOGP_HEADER_SIZE, MOGP_LIQUID_TYPE_OFFSET, WmoRoot,
    parse_wmo_root,
};
use crate::world_frame::ModelRef;

/// Group flag `0x80`: the group is unreachable and carries no collision.
pub const WMO_GROUP_FLAG_UNREACHABLE: u32 = 0x80;

/// Group flag `0x800`: the group has a `MODR` doodad reference list.
pub const WMO_GROUP_FLAG_HAS_DOODADS: u32 = 0x800;

/// Group flag `0x1000`: the group has liquid (`MLIQ`).
pub const WMO_GROUP_FLAG_HAS_WATER: u32 = 0x1000;

/// Group flag `0x2000`: the group is an interior group (the indoor bit).
pub const WMO_GROUP_FLAG_INTERIOR: u32 = 0x2000;

/// Group flag `0x80000`: the liquid is ocean, not water (it changes the liquid type mapping).
pub const WMO_GROUP_FLAG_OCEAN_NOT_WATER: u32 = 0x8_0000;

/// Group flag `0x4000000`: the group is an antiportal and carries no collision.
pub const WMO_GROUP_FLAG_ANTIPORTAL: u32 = 0x400_0000;

/// Root flag `0x4` of `MOHD`: the liquid id of a group is read as a `LiquidType` id directly.
const WMO_ROOT_FLAG_LIQUID_IDS: u16 = 0x4;

/// Size in bytes of one `MODS` doodad set record.
const MODS_ENTRY_SIZE: usize = 32;

/// Size in bytes of the name field of a `MODS` record.
const MODS_NAME_SIZE: usize = 20;

/// Size in bytes of one `MODD` doodad definition record.
const MODD_ENTRY_SIZE: usize = 40;

/// Size in bytes of one `MLIQ` vertex.
const MLIQ_VERTEX_SIZE: usize = 8;

/// Offset of the `f32` height inside one `MLIQ` vertex.
const MLIQ_HEIGHT_OFFSET: usize = 4;

/// Low nibble of an `MLIQ` tile flag byte: the legacy liquid type, and `0x0F` for no liquid.
const MLIQ_TILE_TYPE_MASK: u8 = 0x0F;

/// Name that marks an antiportal group, compared case-insensitively.
const ANTIPORTAL_NAME: &str = "antiportal";

/// Face flag `0x08`: the face collides.
const FACE_FLAG_COLLISION: u16 = 0x08;

/// Face flag `0x20`: the face collides unless it is also flagged `0x04`.
const FACE_FLAG_RENDER_COLLISION: u16 = 0x20;

/// Face flag `0x04`: the face is a detail face that does not collide on its own.
const FACE_FLAG_DETAIL: u16 = 0x04;

/// One `MODD` doodad definition of a WMO root: a model placed inside the WMO.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoDoodadDef {
    /// The doodad model, by `FileDataID` or by path.
    pub model: ModelRef,
    /// The 8 flag bits of the definition.
    pub flags: u8,
    /// Position in the WMO-local frame.
    pub position: [f32; 3],
    /// Orientation as the quaternion `(x, y, z, w)`.
    pub rotation: [f32; 4],
    /// Uniform scale.
    pub scale: f32,
}

/// One group slot of a WMO root, from `MOGI`, `MOGN` and `GFID`.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoGroupSlot {
    /// The `MOGI` group flags.
    pub flags: u32,
    /// Group bounding box `(min, max)` in root-local yards, as stored.
    pub bounds: ([f32; 3], [f32; 3]),
    /// The group name from `MOGN`, or `None` when the `MOGI` name offset is `-1`.
    pub name: Option<String>,
    /// The `FileDataID` of the LOD0 group file, or `None` when `GFID` has no entry or holds `0`.
    pub lod0_fdid: Option<u32>,
}

/// One `MODS` doodad set: a range of `MODD` definitions.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoDoodadSet {
    /// The set name.
    pub name: String,
    /// Index of the first doodad of the set, as stored in the file.
    pub start: u32,
    /// Number of doodads of the set, as stored in the file.
    pub count: u32,
}

/// The collision-relevant data of a WMO root file.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoCollisionRoot {
    /// The 16-bit `MOHD` root flags.
    pub flags: u16,
    /// Root bounding box `(min, max)` in root-local yards.
    pub bounds: ([f32; 3], [f32; 3]),
    /// One slot per `MOGI` record, in file order.
    pub groups: Vec<WmoGroupSlot>,
    /// The `MODS` doodad sets, in file order.
    pub doodad_sets: Vec<WmoDoodadSet>,
    /// The `MODD` doodad definitions; their count comes from the chunk size.
    pub doodads: Vec<WmoDoodadDef>,
}

/// The `MLIQ` liquid grid of a WMO group.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoLiquidGrid {
    /// Vertex counts `[x, y]`.
    pub verts: [u32; 2],
    /// Tile counts `[x, y]`.
    pub tiles: [u32; 2],
    /// Corner of the grid `(x, y, z)` in root-local yards, as stored.
    pub corner: [f32; 3],
    /// Vertex heights, index `y * verts[0] + x`, as stored (a `0.0` height is kept).
    pub heights: Vec<f32>,
    /// Tile flags, index `x + y * tiles[0]`. A tile exists when the low nibble is not `0x0F`, and the low nibble is
    /// its legacy liquid type. A tile that touches a non-finite height has its low nibble set to `0x0F`.
    pub tile_flags: Vec<u8>,
    /// Number of vertices whose height is not finite.
    pub non_finite_heights: u32,
}

/// The liquid of a WMO group.
#[derive(Debug, Clone, PartialEq)]
pub enum WmoGroupLiquid {
    /// The group has no liquid.
    None,
    /// The group has an `MLIQ` grid with at least one active tile.
    Grid(WmoLiquidGrid),
    /// The group is flagged `0x1000` but has no usable `MLIQ`: the liquid covers the whole group.
    WholeGroup,
}

/// The `LiquidType` of a WMO group liquid.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WmoLiquidType {
    /// The resolved `LiquidType` id.
    Type(u32),
    /// The group liquid id is `0` although the group has liquid: no type can be told.
    Unresolved,
}

/// The collision data of one WMO group file.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoGroupCollision {
    /// The full `MOGP` group flags.
    pub flags: u32,
    /// Group bounding box `(min, max)` in root-local yards, as stored.
    pub bounds: ([f32; 3], [f32; 3]),
    /// The `MOGP` group liquid id (offset 52).
    pub group_liquid: u32,
    /// Root-local vertices, z up, yards.
    pub vertices: Vec<[f32; 3]>,
    /// Collidable faces only (L11), file order and winding.
    pub triangles: Vec<[u32; 3]>,
    /// Index of each kept triangle in the group's face list.
    pub face_ids: Vec<u32>,
    /// Number of faces of the group before the collidable filter.
    pub faces_total: u32,
    /// True when both `MOPY` and `MPY2` are present (`MOPY` decided).
    pub both_face_chunks: bool,
    /// True when the indices came from `MOVX` because `MOVI` is absent.
    pub used_movx: bool,
    /// The `MODR` doodad references, in file order.
    pub doodad_refs: Vec<u16>,
    /// The group liquid.
    pub liquid: WmoGroupLiquid,
}

/// The first occurrence of each chunk of a WMO root that this reader uses.
#[derive(Default)]
struct RootChunks<'a> {
    /// `MOGI` group records.
    mogi: Option<&'a [u8]>,
    /// `MOGN` group names.
    mogn: Option<&'a [u8]>,
    /// `MODS` doodad sets.
    mods: Option<&'a [u8]>,
    /// `MODD` doodad definitions.
    modd: Option<&'a [u8]>,
    /// `MODI` doodad `FileDataIDs`.
    modi: Option<&'a [u8]>,
    /// `MODN` doodad path table.
    modn: Option<&'a [u8]>,
}

/// How the name field of a `MODD` record is resolved.
enum DoodadNames<'a> {
    /// `MODI`: the name field indexes this `FileDataID` array.
    Ids(Vec<u32>),
    /// `MODN`: the name field is a byte offset into this path table.
    Paths(&'a [u8]),
    /// Neither chunk is present.
    Missing,
}

/// The first occurrence of each chunk of a `MOGP` payload that this reader uses.
#[derive(Default)]
struct GroupChunks<'a> {
    /// `MOVT` vertex positions.
    movt: Option<&'a [u8]>,
    /// `MOVI` `u16` triangle indices.
    movi: Option<&'a [u8]>,
    /// `MOVX` `u32` triangle indices.
    movx: Option<&'a [u8]>,
    /// `MOPY` face flags and materials.
    mopy: Option<&'a [u8]>,
    /// `MPY2` face flags and materials.
    mpy2: Option<&'a [u8]>,
    /// `MODR` doodad references.
    modr: Option<&'a [u8]>,
    /// `MLIQ` liquid grid.
    mliq: Option<&'a [u8]>,
}

/// Fails with [`WowReadError::LimitExceeded`] when `value` is above `limit`.
///
/// # Arguments
///
/// * `what` - Name of the quantity, reported in the error.
/// * `value` - The declared value.
/// * `limit` - The bound.
///
/// # Errors
///
/// Returns [`WowReadError::LimitExceeded`] when `value > limit`.
fn check_limit(what: &'static str, value: usize, limit: u32) -> Result<()> {
    let declared = u64::try_from(value).unwrap_or(u64::MAX);
    let bound = u64::from(limit);
    if declared > bound {
        return Err(WowReadError::LimitExceeded {
            what,
            value: declared,
            limit: bound,
        });
    }
    Ok(())
}

/// Narrows a stored `f64` vector to `f32`.
///
/// # Arguments
///
/// * `value` - The vector.
///
/// # Returns
///
/// The vector narrowed component by component.
#[allow(
    clippy::cast_possible_truncation,
    reason = "the root bounds were widened from f32, so the narrowing is exact"
)]
fn narrow(value: [f64; 3]) -> [f32; 3] {
    [value[0] as f32, value[1] as f32, value[2] as f32]
}

/// Reads a little-endian `f32` vector.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Offset of the first component.
///
/// # Returns
///
/// The three components.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when fewer than 12 bytes are available at `at`.
fn vec3_f32(data: &[u8], at: usize) -> Result<[f32; 3]> {
    Ok([
        le_f32_at(data, at)?,
        le_f32_at(data, at + 4)?,
        le_f32_at(data, at + 8)?,
    ])
}

/// Tells whether a face collides (L11).
///
/// # Arguments
///
/// * `flags` - The `MOPY` or `MPY2` face flags.
///
/// # Returns
///
/// True when `flags & 0x08 != 0`, or `flags & 0x20 != 0` and `flags & 0x04 == 0`. The material is not tested.
#[must_use]
pub fn is_collidable_face(flags: u16) -> bool {
    let has_collision_flag = flags & FACE_FLAG_COLLISION != 0;
    let has_render_collision = flags & FACE_FLAG_RENDER_COLLISION != 0;
    let is_detail = flags & FACE_FLAG_DETAIL != 0;
    has_collision_flag || (has_render_collision && !is_detail)
}

/// Tells whether a group is left out of collision.
///
/// # Arguments
///
/// * `flags` - The full `MOGP` group flags.
/// * `name` - The group name from `MOGN`, when it has one.
///
/// # Returns
///
/// True when the group is flagged unreachable (`0x80`) or antiportal (`0x4000000`), or is named "antiportal" in any
/// letter case. A skipped group adds no triangle, no liquid and no `MODR` reference.
#[must_use]
pub fn is_skipped_group(flags: u32, name: Option<&str>) -> bool {
    let is_unreachable = flags & WMO_GROUP_FLAG_UNREACHABLE != 0;
    let is_antiportal = flags & WMO_GROUP_FLAG_ANTIPORTAL != 0;
    let is_named_antiportal = name.is_some_and(|text| text.eq_ignore_ascii_case(ANTIPORTAL_NAME));
    is_unreachable || is_antiportal || is_named_antiportal
}

/// Maps a group liquid id to a `LiquidType` id under the "root flag `0x4` set" rows of the mapping table.
///
/// # Arguments
///
/// * `group_flags` - The full `MOGP` group flags.
/// * `group_liquid` - The group liquid id, at least 1.
///
/// # Returns
///
/// The `LiquidType` id.
fn map_with_root_flag(group_flags: u32, group_liquid: u32) -> u32 {
    if group_liquid >= 21 {
        return group_liquid;
    }
    let is_ocean = group_flags & WMO_GROUP_FLAG_OCEAN_NOT_WATER != 0;
    let first = if is_ocean { 14 } else { 13 };
    let table = [first, 14, 19, 20];
    let slot = usize::try_from(group_liquid.saturating_sub(1) & 3).unwrap_or(0);
    table[slot]
}

/// Resolves the `LiquidType` id of a group liquid.
///
/// Presence of the liquid is decided before this function is called.
///
/// # Arguments
///
/// * `root_flags` - The `MOHD` root flags; flag `0x4` selects the `LiquidType` id rows.
/// * `group_flags` - The full `MOGP` group flags; flag `0x80000` turns type 13 into 14.
/// * `group_liquid` - The `MOGP` group liquid id.
/// * `first_tile_legacy` - The legacy type (low nibble) of the first active `MLIQ` tile, or `None` for a whole-group
///   liquid.
///
/// # Returns
///
/// The resolved type, or [`WmoLiquidType::Unresolved`] when `group_liquid` is `0`.
#[must_use]
pub fn resolve_wmo_liquid_type(
    root_flags: u16,
    group_flags: u32,
    group_liquid: u32,
    first_tile_legacy: Option<u8>,
) -> WmoLiquidType {
    if group_liquid == 0 {
        return WmoLiquidType::Unresolved;
    }
    let has_root_flag = root_flags & WMO_ROOT_FLAG_LIQUID_IDS != 0;
    if has_root_flag {
        return WmoLiquidType::Type(map_with_root_flag(group_flags, group_liquid));
    }
    if group_liquid == 15 {
        let legacy_type = match first_tile_legacy {
            Some(1) => 14,
            Some(2) => 19,
            Some(3) => 20,
            _ => 13,
        };
        return WmoLiquidType::Type(legacy_type);
    }
    let shifted = group_liquid.saturating_add(1);
    WmoLiquidType::Type(map_with_root_flag(group_flags, shifted))
}

impl RootChunks<'_> {
    /// Walks the top-level chunks of a root file and keeps the first of each used kind.
    ///
    /// # Arguments
    ///
    /// * `root` - The root file bytes.
    ///
    /// # Returns
    ///
    /// The chunk payloads.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::Format`] when the chunk framing is malformed.
    fn collect(root: &[u8]) -> Result<RootChunks<'_>> {
        let mut found = RootChunks::default();
        for chunk in ChunkIter::new(root) {
            let chunk = chunk?;
            let slot = match &chunk.id {
                b"MOGI" => &mut found.mogi,
                b"MOGN" => &mut found.mogn,
                b"MODS" => &mut found.mods,
                b"MODD" => &mut found.modd,
                b"MODI" => &mut found.modi,
                b"MODN" => &mut found.modn,
                _ => continue,
            };
            if slot.is_none() {
                *slot = Some(chunk.payload);
            }
        }
        Ok(found)
    }
}

/// Builds the group slots of a root.
///
/// # Arguments
///
/// * `base` - The root parsed by [`parse_wmo_root`].
/// * `mogn` - The `MOGN` name table, when present.
///
/// # Returns
///
/// One slot per `MOGI` record.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when a name offset is negative (other than `-1`) or outside `MOGN`.
fn build_group_slots(base: &WmoRoot, mogn: Option<&[u8]>) -> Result<Vec<WmoGroupSlot>> {
    let lod0_count = base.num_groups as usize;
    let table = mogn.unwrap_or(&[]);
    let mut slots = Vec::with_capacity(base.groups.len());
    for (index, info) in base.groups.iter().enumerate() {
        let name = if info.name_offset == -1 {
            None
        } else {
            let offset = usize::try_from(info.name_offset).map_err(|_| {
                format_error(format!("MOGI name offset {} is negative", info.name_offset))
            })?;
            Some(read_c_string(table, offset, "MOGN")?)
        };
        let lod0_fdid = if index < lod0_count {
            base.group_fdids
                .get(index)
                .copied()
                .filter(|fdid| *fdid != 0)
        } else {
            None
        };
        slots.push(WmoGroupSlot {
            flags: info.flags,
            bounds: (narrow(info.bounds_min), narrow(info.bounds_max)),
            name,
            lod0_fdid,
        });
    }
    Ok(slots)
}

/// Parses the `MODS` chunk.
///
/// # Arguments
///
/// * `mods` - The `MODS` payload.
///
/// # Returns
///
/// The sets, with `start` and `count` as stored.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the payload is not a whole number of 32-byte records.
fn parse_doodad_sets(mods: &[u8]) -> Result<Vec<WmoDoodadSet>> {
    if mods.len() % MODS_ENTRY_SIZE != 0 {
        return Err(format_error(format!(
            "MODS chunk is {} bytes, expected a multiple of {MODS_ENTRY_SIZE}",
            mods.len()
        )));
    }
    let mut sets = Vec::with_capacity(mods.len() / MODS_ENTRY_SIZE);
    for record in mods.chunks_exact(MODS_ENTRY_SIZE) {
        let name_bytes = &record[..MODS_NAME_SIZE];
        let name_end = name_bytes
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(MODS_NAME_SIZE);
        sets.push(WmoDoodadSet {
            name: String::from_utf8_lossy(&name_bytes[..name_end]).into_owned(),
            start: le_u32_at(record, MODS_NAME_SIZE)?,
            count: le_u32_at(record, MODS_NAME_SIZE + 4)?,
        });
    }
    Ok(sets)
}

/// Picks how the doodad names are resolved.
///
/// # Arguments
///
/// * `modi` - The `MODI` payload, when present.
/// * `modn` - The `MODN` payload, when present.
///
/// # Returns
///
/// The name source.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when both chunks are present, or `MODI` is not a whole number of `u32` values.
#[allow(
    clippy::similar_names,
    reason = "the parameters are named after the chunk IDs"
)]
fn doodad_names<'a>(modi: Option<&[u8]>, modn: Option<&'a [u8]>) -> Result<DoodadNames<'a>> {
    match (modi, modn) {
        (Some(_), Some(_)) => Err(format_error("WMO root has both MODI and MODN")),
        (Some(modi), None) => {
            if modi.len() % 4 != 0 {
                return Err(format_error(format!(
                    "MODI chunk is {} bytes, expected a multiple of 4",
                    modi.len()
                )));
            }
            let mut ids = Vec::with_capacity(modi.len() / 4);
            for record in modi.chunks_exact(4) {
                ids.push(le_u32_at(record, 0)?);
            }
            Ok(DoodadNames::Ids(ids))
        }
        (None, Some(modn)) => Ok(DoodadNames::Paths(modn)),
        (None, None) => Ok(DoodadNames::Missing),
    }
}

/// Parses the `MODD` chunk.
///
/// # Arguments
///
/// * `modd` - The `MODD` payload.
/// * `names` - The doodad name source.
/// * `limits` - The parse bounds.
///
/// # Returns
///
/// One definition per 40-byte record.
///
/// # Errors
///
/// Returns [`WowReadError::LimitExceeded`] when the record count is above `max_doodads`, and
/// [`WowReadError::Format`] when the length is not a multiple of 40, a doodad has no name source, or a name field
/// points outside its `MODI` array or `MODN` table.
fn parse_doodads(
    modd: &[u8],
    names: &DoodadNames<'_>,
    limits: &ParseLimits,
) -> Result<Vec<WmoDoodadDef>> {
    if modd.len() % MODD_ENTRY_SIZE != 0 {
        return Err(format_error(format!(
            "MODD chunk is {} bytes, expected a multiple of {MODD_ENTRY_SIZE}",
            modd.len()
        )));
    }
    check_limit(
        "wmo doodads",
        modd.len() / MODD_ENTRY_SIZE,
        limits.max_doodads,
    )?;
    let mut doodads = Vec::with_capacity(modd.len() / MODD_ENTRY_SIZE);
    for record in modd.chunks_exact(MODD_ENTRY_SIZE) {
        let packed = le_u32_at(record, 0)?;
        let name_field = packed & 0x00FF_FFFF;
        let flags = packed.to_le_bytes()[3];
        let model = match names {
            DoodadNames::Ids(ids) => {
                let file_data_id = ids.get(name_field as usize).ok_or_else(|| {
                    format_error(format!(
                        "MODD name index {name_field} is outside the {} MODI entries",
                        ids.len()
                    ))
                })?;
                ModelRef::FileDataId(*file_data_id)
            }
            DoodadNames::Paths(table) => {
                let path = read_c_string(table, name_field as usize, "MODN")?;
                ModelRef::Path(path.replace('\\', "/"))
            }
            DoodadNames::Missing => {
                return Err(format_error("MODD has doodads but no MODI or MODN"));
            }
        };
        doodads.push(WmoDoodadDef {
            model,
            flags,
            position: vec3_f32(record, 4)?,
            rotation: [
                le_f32_at(record, 16)?,
                le_f32_at(record, 20)?,
                le_f32_at(record, 24)?,
                le_f32_at(record, 28)?,
            ],
            scale: le_f32_at(record, 32)?,
        });
    }
    Ok(doodads)
}

/// Parses a WMO root file for collision.
///
/// Doodad counts come from the chunk sizes, never from `MOHD`. `lod0_fdid` of each slot uses only the first
/// `MOHD.num_groups` entries of `GFID`. The first chunk of each kind is used.
///
/// # Arguments
///
/// * `root` - The raw bytes of the root file.
/// * `limits` - The parse bounds.
///
/// # Returns
///
/// The collision root.
///
/// # Errors
///
/// Returns [`WowReadError::LimitExceeded`] when `MOGI` declares more than `max_wmo_groups` groups or `MODD` more
/// than `max_doodads` doodads. Returns [`WowReadError::Format`] when the framing, `MOHD`, `MOGI`, `GFID`, `MODS` or
/// `MODD` is malformed, both `MODI` and `MODN` are present, a doodad has neither, or a doodad or group name index is
/// outside its table.
pub fn parse_wmo_collision_root(root: &[u8], limits: &ParseLimits) -> Result<WmoCollisionRoot> {
    let chunks = RootChunks::collect(root)?;
    let group_records = chunks.mogi.map_or(0, |mogi| mogi.len() / MOGI_ENTRY_SIZE);
    check_limit("wmo groups", group_records, limits.max_wmo_groups)?;
    let modd = chunks.modd.unwrap_or(&[]);
    check_limit(
        "wmo doodads",
        modd.len() / MODD_ENTRY_SIZE,
        limits.max_doodads,
    )?;

    let base = parse_wmo_root(root)?;
    let names = doodad_names(chunks.modi, chunks.modn)?;
    let doodads = parse_doodads(modd, &names, limits)?;
    let doodad_sets = parse_doodad_sets(chunks.mods.unwrap_or(&[]))?;
    let groups = build_group_slots(&base, chunks.mogn)?;
    Ok(WmoCollisionRoot {
        flags: base.flags,
        bounds: (narrow(base.bounds_min), narrow(base.bounds_max)),
        groups,
        doodad_sets,
        doodads,
    })
}

impl WmoCollisionRoot {
    /// Collects the doodad indices of set 0 and of `doodad_set`, clipped to the doodads that exist.
    ///
    /// # Arguments
    ///
    /// * `doodad_set` - The doodad set of the placement.
    ///
    /// # Returns
    ///
    /// The ascending indices without duplicates, and whether `doodad_set` was out of range (non-zero and not below
    /// the set count).
    fn set_indices(&self, doodad_set: u16) -> (BTreeSet<u32>, bool) {
        let mut indices = BTreeSet::new();
        let mut out_of_range = false;
        if let Some(base_set) = self.doodad_sets.first() {
            self.add_clipped_range(base_set, &mut indices);
        }
        if doodad_set != 0 {
            match self.doodad_sets.get(usize::from(doodad_set)) {
                Some(selected) => self.add_clipped_range(selected, &mut indices),
                None => out_of_range = true,
            }
        }
        (indices, out_of_range)
    }

    /// Adds the indices of one set that exist in `doodads`.
    ///
    /// # Arguments
    ///
    /// * `set` - The doodad set.
    /// * `indices` - The collection that receives the indices.
    fn add_clipped_range(&self, set: &WmoDoodadSet, indices: &mut BTreeSet<u32>) {
        let doodad_count = u64::try_from(self.doodads.len()).unwrap_or(u64::MAX);
        let start = u64::from(set.start);
        let end = (start + u64::from(set.count)).min(doodad_count);
        for index in start..end {
            if let Ok(index) = u32::try_from(index) {
                indices.insert(index);
            }
        }
    }

    /// Lists the doodads active for `doodad_set` and referenced by a non-skipped group.
    ///
    /// # Arguments
    ///
    /// * `doodad_set` - The doodad set of the placement.
    /// * `referenced` - The `MODR` references of the non-skipped LOD0 groups.
    ///
    /// # Returns
    ///
    /// The ascending doodad indices of set 0 and of `doodad_set` (when non-zero and below the set count) that appear
    /// in `referenced`, and `true` when `doodad_set` was out of range. A range past the doodad count is clipped.
    #[must_use]
    pub fn active_doodads(&self, doodad_set: u16, referenced: &BTreeSet<u16>) -> (Vec<u32>, bool) {
        let (indices, out_of_range) = self.set_indices(doodad_set);
        let active: Vec<u32> = indices
            .into_iter()
            .filter(|index| {
                u16::try_from(*index).is_ok_and(|reference| referenced.contains(&reference))
            })
            .collect();
        (active, out_of_range)
    }

    /// Lists the doodads of set 0 and of `doodad_set`, without the `MODR` filter.
    ///
    /// # Arguments
    ///
    /// * `doodad_set` - The doodad set of the placement.
    ///
    /// # Returns
    ///
    /// The ascending doodad indices of set 0 and of `doodad_set` (when non-zero and below the set count), clipped to
    /// the doodads that exist.
    #[must_use]
    pub fn doodads_in_sets(&self, doodad_set: u16) -> Vec<u32> {
        let (indices, _) = self.set_indices(doodad_set);
        indices.into_iter().collect()
    }
}

impl GroupChunks<'_> {
    /// Walks the subchunks of a `MOGP` body and keeps the first of each used kind.
    ///
    /// # Arguments
    ///
    /// * `body` - The `MOGP` payload after its 68-byte header.
    ///
    /// # Returns
    ///
    /// The subchunk payloads.
    ///
    /// # Errors
    ///
    /// Returns [`WowReadError::Format`] when the subchunk framing is malformed.
    fn collect(body: &[u8]) -> Result<GroupChunks<'_>> {
        let mut found = GroupChunks::default();
        for chunk in ChunkIter::new(body) {
            let chunk = chunk?;
            let slot = match &chunk.id {
                b"MOVT" => &mut found.movt,
                b"MOVI" => &mut found.movi,
                b"MOVX" => &mut found.movx,
                b"MOPY" => &mut found.mopy,
                b"MPY2" => &mut found.mpy2,
                b"MODR" => &mut found.modr,
                b"MLIQ" => &mut found.mliq,
                _ => continue,
            };
            if slot.is_none() {
                *slot = Some(chunk.payload);
            }
        }
        Ok(found)
    }
}

/// Parses the `MOVT` vertices.
///
/// # Arguments
///
/// * `movt` - The `MOVT` payload, when present.
/// * `limits` - The parse bounds.
///
/// # Returns
///
/// The vertices.
///
/// # Errors
///
/// Returns [`WowReadError::LimitExceeded`] when the vertex count is above `max_group_vertices`, and
/// [`WowReadError::Format`] when the length is not a multiple of 12.
fn parse_vertices(movt: Option<&[u8]>, limits: &ParseLimits) -> Result<Vec<[f32; 3]>> {
    let movt = movt.unwrap_or(&[]);
    if movt.len() % 12 != 0 {
        return Err(format_error(format!(
            "MOVT chunk is {} bytes, expected a multiple of 12",
            movt.len()
        )));
    }
    check_limit(
        "wmo group vertices",
        movt.len() / 12,
        limits.max_group_vertices,
    )?;
    let mut vertices = Vec::with_capacity(movt.len() / 12);
    for record in movt.chunks_exact(12) {
        vertices.push(vec3_f32(record, 0)?);
    }
    Ok(vertices)
}

/// Parses the triangle indices from `MOVI`, or from `MOVX` when `MOVI` is absent.
///
/// # Arguments
///
/// * `movi` - The `MOVI` payload, when present.
/// * `movx` - The `MOVX` payload, when present.
/// * `limits` - The parse bounds.
///
/// # Returns
///
/// The index triples and whether `MOVX` was used.
///
/// # Errors
///
/// Returns [`WowReadError::LimitExceeded`] when the face count is above `max_group_faces`, and
/// [`WowReadError::Format`] when the length is not a whole number of triples.
#[allow(
    clippy::similar_names,
    reason = "the parameters are named after the chunk IDs"
)]
fn parse_indices(
    movi: Option<&[u8]>,
    movx: Option<&[u8]>,
    limits: &ParseLimits,
) -> Result<(Vec<[u32; 3]>, bool)> {
    let (payload, index_size, used_movx) = match (movi, movx) {
        (Some(movi), _) => (movi, 2, false),
        (None, Some(movx)) => (movx, 4, true),
        (None, None) => return Ok((Vec::new(), false)),
    };
    let triple_size = index_size * 3;
    if payload.len() % triple_size != 0 {
        return Err(format_error(format!(
            "{} chunk is {} bytes, expected a multiple of {triple_size}",
            if used_movx { "MOVX" } else { "MOVI" },
            payload.len()
        )));
    }
    check_limit(
        "wmo group faces",
        payload.len() / triple_size,
        limits.max_group_faces,
    )?;
    let mut triangles = Vec::with_capacity(payload.len() / triple_size);
    for record in payload.chunks_exact(triple_size) {
        let triangle = if used_movx {
            [
                le_u32_at(record, 0)?,
                le_u32_at(record, 4)?,
                le_u32_at(record, 8)?,
            ]
        } else {
            [
                u32::from(le_u16_at(record, 0)?),
                u32::from(le_u16_at(record, 2)?),
                u32::from(le_u16_at(record, 4)?),
            ]
        };
        triangles.push(triangle);
    }
    Ok((triangles, used_movx))
}

/// Reads the face flags of a group from `MOPY`, or from `MPY2` when `MOPY` is absent.
///
/// # Arguments
///
/// * `mopy` - The `MOPY` payload, when present.
/// * `mpy2` - The `MPY2` payload, when present.
/// * `face_count` - The number of triangles of the group.
///
/// # Returns
///
/// One flag word per face and whether both chunks are present.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the face count of the chosen chunk (zero when neither exists) differs from
/// `face_count`.
fn parse_face_flags(
    mopy: Option<&[u8]>,
    mpy2: Option<&[u8]>,
    face_count: usize,
) -> Result<(Vec<u16>, bool)> {
    let both_chunks = mopy.is_some() && mpy2.is_some();
    let (payload, record_size, name) = match (mopy, mpy2) {
        (Some(mopy), _) => (mopy, 2, "MOPY"),
        (None, Some(mpy2)) => (mpy2, 4, "MPY2"),
        (None, None) => (&[][..], 2, "MOPY"),
    };
    let faces = payload.len() / record_size;
    if payload.len() % record_size != 0 || faces != face_count {
        return Err(format_error(format!(
            "{name} chunk is {} bytes for {face_count} triangles, expected {}",
            payload.len(),
            face_count * record_size
        )));
    }
    let mut flags = Vec::with_capacity(faces);
    for record in payload.chunks_exact(record_size) {
        let face_flags = if record_size == 2 {
            u16::from(record[0])
        } else {
            le_u16_at(record, 0)?
        };
        flags.push(face_flags);
    }
    Ok((flags, both_chunks))
}

/// Parses the `MLIQ` grid of a group.
///
/// # Arguments
///
/// * `mliq` - The `MLIQ` payload.
///
/// # Returns
///
/// The grid. A tile that touches a non-finite height has its low nibble set to `0x0F`.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the payload is shorter than its header declares, or the vertex grid is
/// smaller than the tile grid plus one in a direction.
fn parse_liquid_grid(mliq: &[u8]) -> Result<WmoLiquidGrid> {
    if mliq.len() < MLIQ_HEADER_SIZE {
        return Err(format_error(format!(
            "MLIQ chunk is {} bytes, expected at least {MLIQ_HEADER_SIZE}",
            mliq.len()
        )));
    }
    let verts = [le_u32_at(mliq, 0)?, le_u32_at(mliq, 4)?];
    let tiles = [le_u32_at(mliq, 8)?, le_u32_at(mliq, 12)?];
    let corner = vec3_f32(mliq, 16)?;
    let vertex_count = (verts[0] as usize).checked_mul(verts[1] as usize);
    let tile_count = (tiles[0] as usize).checked_mul(tiles[1] as usize);
    let (Some(vertex_count), Some(tile_count)) = (vertex_count, tile_count) else {
        return Err(format_error("MLIQ grid size overflows"));
    };
    let vertex_bytes = vertex_count.checked_mul(MLIQ_VERTEX_SIZE);
    let needed = vertex_bytes
        .and_then(|bytes| bytes.checked_add(tile_count))
        .and_then(|bytes| bytes.checked_add(MLIQ_HEADER_SIZE));
    let fits = needed.is_some_and(|size| size <= mliq.len());
    if !fits {
        return Err(format_error(format!(
            "MLIQ chunk is {} bytes, too short for {} x {} vertices and {} x {} tiles",
            mliq.len(),
            verts[0],
            verts[1],
            tiles[0],
            tiles[1]
        )));
    }
    let has_tiles = tile_count > 0;
    let grid_too_small = u64::from(verts[0]) < u64::from(tiles[0]) + 1
        || u64::from(verts[1]) < u64::from(tiles[1]) + 1;
    if has_tiles && grid_too_small {
        return Err(format_error(format!(
            "MLIQ vertex grid {} x {} is smaller than the tile grid {} x {} plus one",
            verts[0], verts[1], tiles[0], tiles[1]
        )));
    }

    let mut heights = Vec::with_capacity(vertex_count);
    for index in 0..vertex_count {
        let at = MLIQ_HEADER_SIZE + index * MLIQ_VERTEX_SIZE + MLIQ_HEIGHT_OFFSET;
        heights.push(le_f32_at(mliq, at)?);
    }
    let flags_at = MLIQ_HEADER_SIZE + vertex_count * MLIQ_VERTEX_SIZE;
    let mut tile_flags = bytes_at(mliq, flags_at, tile_count)?.to_vec();

    let mut non_finite_heights: u32 = 0;
    let columns = verts[0] as usize;
    let tile_columns = tiles[0] as usize;
    let tile_rows = tiles[1] as usize;
    for (index, height) in heights.iter().enumerate() {
        if height.is_finite() {
            continue;
        }
        non_finite_heights = non_finite_heights.saturating_add(1);
        let vertex_x = index % columns;
        let vertex_y = index / columns;
        for tile_y in vertex_y.saturating_sub(1)..=vertex_y {
            for tile_x in vertex_x.saturating_sub(1)..=vertex_x {
                if tile_x < tile_columns && tile_y < tile_rows {
                    tile_flags[tile_x + tile_y * tile_columns] |= MLIQ_TILE_TYPE_MASK;
                }
            }
        }
    }
    Ok(WmoLiquidGrid {
        verts,
        tiles,
        corner,
        heights,
        tile_flags,
        non_finite_heights,
    })
}

/// Decides the liquid of a group from its flags and its `MLIQ`.
///
/// # Arguments
///
/// * `mliq` - The `MLIQ` payload, when present.
/// * `flags` - The full `MOGP` group flags.
///
/// # Returns
///
/// A grid when `MLIQ` has at least one active tile, otherwise the whole group when flag `0x1000` is set, otherwise
/// none.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the `MLIQ` is malformed.
fn parse_group_liquid(mliq: Option<&[u8]>, flags: u32) -> Result<WmoGroupLiquid> {
    if let Some(mliq) = mliq {
        let grid = parse_liquid_grid(mliq)?;
        let has_active_tile = grid
            .tile_flags
            .iter()
            .any(|flag| flag & MLIQ_TILE_TYPE_MASK != MLIQ_TILE_TYPE_MASK);
        if has_active_tile {
            return Ok(WmoGroupLiquid::Grid(grid));
        }
    }
    let has_water_flag = flags & WMO_GROUP_FLAG_HAS_WATER != 0;
    if has_water_flag {
        return Ok(WmoGroupLiquid::WholeGroup);
    }
    Ok(WmoGroupLiquid::None)
}

/// Parses the `MODR` doodad references.
///
/// # Arguments
///
/// * `modr` - The `MODR` payload, when present.
///
/// # Returns
///
/// The references in file order.
///
/// # Errors
///
/// Returns [`WowReadError::Format`] when the length is odd.
fn parse_doodad_refs(modr: Option<&[u8]>) -> Result<Vec<u16>> {
    let modr = modr.unwrap_or(&[]);
    if modr.len() % 2 != 0 {
        return Err(format_error(format!(
            "MODR chunk is {} bytes, expected a multiple of 2",
            modr.len()
        )));
    }
    let mut references = Vec::with_capacity(modr.len() / 2);
    for record in modr.chunks_exact(2) {
        references.push(le_u16_at(record, 0)?);
    }
    Ok(references)
}

/// Parses a WMO group file for collision.
///
/// Reads every group as stored. It does not apply the skip rule, which needs the `MOGN` name: callers apply
/// [`is_skipped_group`] and then ignore the triangles, liquid and `MODR` references of a skipped group. Only faces
/// that satisfy [`is_collidable_face`] are kept.
///
/// # Arguments
///
/// * `group` - The raw bytes of the group file.
/// * `limits` - The parse bounds.
///
/// # Returns
///
/// The group collision data.
///
/// # Errors
///
/// Returns [`WowReadError::LimitExceeded`] when the vertex or face count is above its bound. Returns
/// [`WowReadError::Format`] when `MOGP` is missing or shorter than 68 bytes, a subchunk is malformed, an index is
/// outside `MOVT`, or the face attribute count differs from the triangle count.
pub fn parse_wmo_group_collision(group: &[u8], limits: &ParseLimits) -> Result<WmoGroupCollision> {
    let mut mogp: Option<&[u8]> = None;
    for chunk in ChunkIter::new(group) {
        let chunk = chunk?;
        if &chunk.id == b"MOGP" {
            mogp = Some(chunk.payload);
            break;
        }
    }
    let mogp = mogp.ok_or_else(|| format_error("WMO group file has no MOGP chunk"))?;
    if mogp.len() < MOGP_HEADER_SIZE {
        return Err(format_error(format!(
            "MOGP chunk is {} bytes, expected at least {MOGP_HEADER_SIZE}",
            mogp.len()
        )));
    }
    let flags = le_u32_at(mogp, 8)?;
    let bounds = (vec3_f32(mogp, 12)?, vec3_f32(mogp, 24)?);
    let group_liquid = le_u32_at(mogp, MOGP_LIQUID_TYPE_OFFSET)?;

    let body = bytes_at(mogp, MOGP_HEADER_SIZE, mogp.len() - MOGP_HEADER_SIZE)?;
    let chunks = GroupChunks::collect(body)?;
    let vertices = parse_vertices(chunks.movt, limits)?;
    let (all_triangles, used_movx) = parse_indices(chunks.movi, chunks.movx, limits)?;
    let vertex_count = vertices.len();
    let largest_index = all_triangles.iter().flatten().copied().max();
    if let Some(largest) = largest_index.filter(|index| *index as usize >= vertex_count) {
        return Err(format_error(format!(
            "face index {largest} is outside the {vertex_count} MOVT vertices"
        )));
    }
    let (face_flags, both_face_chunks) =
        parse_face_flags(chunks.mopy, chunks.mpy2, all_triangles.len())?;

    let mut triangles = Vec::new();
    let mut face_ids = Vec::new();
    for (face_id, (triangle, face)) in all_triangles.iter().zip(&face_flags).enumerate() {
        if is_collidable_face(*face) {
            triangles.push(*triangle);
            face_ids.push(u32::try_from(face_id).unwrap_or(u32::MAX));
        }
    }
    Ok(WmoGroupCollision {
        flags,
        bounds,
        group_liquid,
        vertices,
        triangles,
        face_ids,
        faces_total: u32::try_from(all_triangles.len()).unwrap_or(u32::MAX),
        both_face_chunks,
        used_movx,
        doodad_refs: parse_doodad_refs(chunks.modr)?,
        liquid: parse_group_liquid(chunks.mliq, flags)?,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fmt::Debug;

    use super::{
        ModelRef, ParseLimits, WMO_GROUP_FLAG_ANTIPORTAL, WMO_GROUP_FLAG_HAS_DOODADS,
        WMO_GROUP_FLAG_HAS_WATER, WMO_GROUP_FLAG_INTERIOR, WMO_GROUP_FLAG_OCEAN_NOT_WATER,
        WMO_GROUP_FLAG_UNREACHABLE, WmoCollisionRoot, WmoDoodadDef, WmoDoodadSet,
        WmoGroupCollision, WmoGroupLiquid, WmoGroupSlot, WmoLiquidGrid, WmoLiquidType,
        WowReadError, is_collidable_face, is_skipped_group, parse_wmo_collision_root,
        parse_wmo_group_collision, resolve_wmo_liquid_type,
    };
    use crate::test_fixtures::{LeWriter, assert_never_panics, chunk, wmo_group, wmo_root};

    /// Gives the default parse bounds.
    fn limits() -> ParseLimits {
        ParseLimits::default()
    }

    /// Frames a `MOPY` chunk from `(flags, material)` pairs.
    fn mopy(faces: &[(u8, u8)]) -> Vec<u8> {
        let payload: Vec<u8> = faces
            .iter()
            .flat_map(|(flags, material)| [*flags, *material])
            .collect();
        chunk("MOPY", &payload)
    }

    /// Frames an `MPY2` chunk from `(flags, material)` pairs.
    fn mpy2(faces: &[(u16, u16)]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for (flags, material) in faces {
            writer = writer.u16(*flags).u16(*material);
        }
        chunk("MPY2", &writer.finish())
    }

    /// Frames a `MOVT` chunk.
    fn movt(vertices: &[[f32; 3]]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for vertex in vertices {
            writer = writer.vec3(*vertex);
        }
        chunk("MOVT", &writer.finish())
    }

    /// Frames a `MOVI` chunk of `u16` triples.
    fn movi(triangles: &[[u16; 3]]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for triangle in triangles {
            writer = writer.u16(triangle[0]).u16(triangle[1]).u16(triangle[2]);
        }
        chunk("MOVI", &writer.finish())
    }

    /// Frames a `MOVX` chunk of `u32` triples.
    fn movx(triangles: &[[u32; 3]]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for triangle in triangles {
            writer = writer.u32(triangle[0]).u32(triangle[1]).u32(triangle[2]);
        }
        chunk("MOVX", &writer.finish())
    }

    /// Frames a `MODR` chunk.
    fn modr(references: &[u16]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for reference in references {
            writer = writer.u16(*reference);
        }
        chunk("MODR", &writer.finish())
    }

    /// The fields of an `MLIQ` chunk.
    struct LiquidSpec {
        verts: [u32; 2],
        tiles: [u32; 2],
        corner: [f32; 3],
        heights: Vec<f32>,
        tile_flags: Vec<u8>,
    }

    /// Builds a liquid grid whose vertices all share `height` and whose tiles all share `tile_flag`.
    fn flat_liquid(tiles: [u32; 2], tile_flag: u8, height: f32) -> LiquidSpec {
        let verts = [tiles[0] + 1, tiles[1] + 1];
        LiquidSpec {
            verts,
            tiles,
            corner: [10.0, 20.0, 5.0],
            heights: vec![height; (verts[0] * verts[1]) as usize],
            tile_flags: vec![tile_flag; (tiles[0] * tiles[1]) as usize],
        }
    }

    /// Frames an `MLIQ` chunk.
    fn mliq(spec: &LiquidSpec) -> Vec<u8> {
        let mut writer = LeWriter::new()
            .u32(spec.verts[0])
            .u32(spec.verts[1])
            .u32(spec.tiles[0])
            .u32(spec.tiles[1])
            .vec3(spec.corner)
            .u16(7);
        for height in &spec.heights {
            writer = writer.u32(0).f32(*height);
        }
        let mut payload = writer.finish();
        payload.extend_from_slice(&spec.tile_flags);
        chunk("MLIQ", &payload)
    }

    /// Builds a `MODS` payload from `(name, start, count)` triples.
    fn mods(sets: &[(&str, u32, u32)]) -> Vec<u8> {
        let mut out = Vec::new();
        for (name, start, count) in sets {
            let mut name_bytes = name.as_bytes().to_vec();
            name_bytes.resize(20, 0);
            out.extend_from_slice(&name_bytes);
            out.extend_from_slice(&LeWriter::new().u32(*start).u32(*count).u32(0).finish());
        }
        out
    }

    /// The fields of one `MODD` record.
    struct DoodadSpec {
        name_field: u32,
        flags: u8,
        position: [f32; 3],
        rotation: [f32; 4],
        scale: f32,
    }

    /// Builds a doodad spec with the given name field and neutral values.
    fn doodad(name_field: u32) -> DoodadSpec {
        DoodadSpec {
            name_field,
            flags: 0,
            position: [1.0, 2.0, 3.0],
            rotation: [0.0, 0.0, 0.0, 1.0],
            scale: 1.0,
        }
    }

    /// Builds a `MODD` payload.
    fn modd(doodads: &[DoodadSpec]) -> Vec<u8> {
        let mut out = Vec::new();
        for spec in doodads {
            let packed = (u32::from(spec.flags) << 24) | spec.name_field;
            out.extend_from_slice(
                &LeWriter::new()
                    .u32(packed)
                    .vec3(spec.position)
                    .f32(spec.rotation[0])
                    .f32(spec.rotation[1])
                    .f32(spec.rotation[2])
                    .f32(spec.rotation[3])
                    .f32(spec.scale)
                    .u32(0xFFFF_FFFF)
                    .finish(),
            );
        }
        out
    }

    /// Frames a `MODI` chunk.
    fn modi(ids: &[u32]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for id in ids {
            writer = writer.u32(*id);
        }
        chunk("MODI", &writer.finish())
    }

    /// Frames a `MODN` chunk.
    fn modn(table: &[u8]) -> Vec<u8> {
        chunk("MODN", table)
    }

    /// Builds a 64-byte `MOHD` payload; the doodad counts at offsets 16, 20 and 24 hold `declared_doodads`.
    fn mohd(num_groups: u32, flags: u16, declared_doodads: u32) -> Vec<u8> {
        LeWriter::new()
            .u32(0)
            .u32(num_groups)
            .u32(0)
            .u32(0)
            .u32(declared_doodads)
            .u32(declared_doodads)
            .u32(declared_doodads)
            .u32(0)
            .u32(7)
            .vec3([-1.0, -2.0, -3.0])
            .vec3([4.0, 5.0, 6.0])
            .u16(flags)
            .u16(0)
            .finish()
    }

    /// Builds a `MOGI` payload from `(flags, name offset)` pairs.
    fn mogi(groups: &[(u32, i32)]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for (flags, name_offset) in groups {
            writer = writer
                .u32(*flags)
                .vec3([-1.0, -1.0, -1.0])
                .vec3([1.0, 1.0, 1.0])
                .u32(u32::from_le_bytes(name_offset.to_le_bytes()));
        }
        writer.finish()
    }

    /// Builds a `GFID` payload.
    fn gfid(ids: &[u32]) -> Vec<u8> {
        let mut writer = LeWriter::new();
        for id in ids {
            writer = writer.u32(*id);
        }
        writer.finish()
    }

    /// The payloads of a synthetic root file.
    struct RootParts {
        mohd: Vec<u8>,
        mogi: Vec<u8>,
        gfid: Vec<u8>,
        mogn: Vec<u8>,
        mods: Vec<u8>,
        modd: Vec<u8>,
        names: Vec<u8>,
    }

    impl RootParts {
        /// Assembles the root file.
        fn build(&self) -> Vec<u8> {
            wmo_root(
                &self.mohd,
                &self.mogi,
                &self.gfid,
                &self.mogn,
                &self.mods,
                &self.modd,
                &self.names,
            )
        }
    }

    /// A root with one unnamed group and no doodads.
    fn base_parts() -> RootParts {
        RootParts {
            mohd: mohd(1, 0, 0),
            mogi: mogi(&[(0, -1)]),
            gfid: gfid(&[100]),
            mogn: Vec::new(),
            mods: Vec::new(),
            modd: Vec::new(),
            names: Vec::new(),
        }
    }

    /// Parses a root with the default bounds.
    fn parse_root(bytes: &[u8]) -> WmoCollisionRoot {
        parse_wmo_collision_root(bytes, &limits()).unwrap()
    }

    /// Builds a root with the given sets and `doodad_count` doodads, each resolved through `MODI`.
    fn root_with_doodads(sets: &[(&str, u32, u32)], doodad_count: u32) -> WmoCollisionRoot {
        let doodads: Vec<DoodadSpec> = (0..doodad_count).map(doodad).collect();
        let ids: Vec<u32> = (0..doodad_count).map(|index| 1000 + index).collect();
        let parts = RootParts {
            mods: mods(sets),
            modd: modd(&doodads),
            names: modi(&ids),
            ..base_parts()
        };
        parse_root(&parts.build())
    }

    /// Builds a 68-byte `MOGP` header.
    fn mogp_header(flags: u32, group_liquid: u32) -> Vec<u8> {
        LeWriter::new()
            .u32(0)
            .u32(0)
            .u32(flags)
            .vec3([-1.0, -2.0, -3.0])
            .vec3([4.0, 5.0, 6.0])
            .u32(0)
            .u32(0)
            .u32(0)
            .u32(0)
            .u32(group_liquid)
            .u32(0)
            .u32(0)
            .u32(0)
            .finish()
    }

    /// Assembles a group file from a header and framed subchunks.
    fn group_file(flags: u32, group_liquid: u32, subchunks: &[Vec<u8>]) -> Vec<u8> {
        let body: Vec<u8> = subchunks.concat();
        wmo_group(&mogp_header(flags, group_liquid), &body)
    }

    /// Parses a group with the default bounds.
    fn parse_group(bytes: &[u8]) -> WmoGroupCollision {
        parse_wmo_group_collision(bytes, &limits()).unwrap()
    }

    /// Four vertices of a unit quad.
    fn quad() -> Vec<[f32; 3]> {
        vec![
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ]
    }

    /// Eight distinct triangles over the quad.
    fn eight_triangles() -> Vec<[u16; 3]> {
        let pattern = [[0, 1, 2], [0, 2, 3], [1, 2, 3], [0, 1, 3]];
        let mut triangles = pattern.to_vec();
        triangles.extend_from_slice(&pattern);
        triangles
    }

    /// The face flags of the G10 case.
    const G10_FLAGS: [u8; 8] = [0x08, 0x20, 0x24, 0x04, 0x00, 0x48, 0x60, 0x2C];

    /// Unwraps the grid of a group liquid.
    fn grid_of(group: &WmoGroupCollision) -> &WmoLiquidGrid {
        let WmoGroupLiquid::Grid(grid) = &group.liquid else {
            panic!("expected a liquid grid, got {:?}", group.liquid);
        };
        grid
    }

    /// Checks that a parse failed with `LimitExceeded` of the given quantity, value and limit.
    fn assert_limit<T: Debug>(
        outcome: Result<T, WowReadError>,
        what: &str,
        value: u64,
        limit: u64,
    ) {
        match outcome {
            Err(WowReadError::LimitExceeded {
                what: got_what,
                value: got_value,
                limit: got_limit,
            }) => {
                assert_eq!(got_what, what);
                assert_eq!(got_value, value);
                assert_eq!(got_limit, limit);
            }
            other => panic!("expected LimitExceeded for {what}, got {other:?}"),
        }
    }

    /// Checks that a parse failed with a format error.
    fn assert_format<T: Debug>(outcome: Result<T, WowReadError>) {
        match outcome {
            Err(WowReadError::Format(_)) => {}
            other => panic!("expected a format error, got {other:?}"),
        }
    }

    #[test]
    fn every_public_type_is_debug_clone_and_partial_eq() {
        fn assert_traits<T: Debug + Clone + PartialEq>() {}
        assert_traits::<WmoDoodadDef>();
        assert_traits::<WmoGroupSlot>();
        assert_traits::<WmoDoodadSet>();
        assert_traits::<WmoCollisionRoot>();
        assert_traits::<WmoLiquidGrid>();
        assert_traits::<WmoGroupLiquid>();
        assert_traits::<WmoLiquidType>();
        assert_traits::<WmoGroupCollision>();
    }

    #[test]
    fn group_flag_constants_hold_their_documented_bits() {
        assert_eq!(WMO_GROUP_FLAG_UNREACHABLE, 0x80);
        assert_eq!(WMO_GROUP_FLAG_HAS_DOODADS, 0x800);
        assert_eq!(WMO_GROUP_FLAG_HAS_WATER, 0x1000);
        assert_eq!(WMO_GROUP_FLAG_INTERIOR, 0x2000);
        assert_eq!(WMO_GROUP_FLAG_OCEAN_NOT_WATER, 0x8_0000);
        assert_eq!(WMO_GROUP_FLAG_ANTIPORTAL, 0x400_0000);
    }

    #[test]
    fn root_reports_flags_bounds_and_group_slots() {
        let parts = RootParts {
            mohd: mohd(3, 0x4, 0),
            mogi: mogi(&[(0x8, 0), (0x2000, 6), (0x80, -1)]),
            gfid: gfid(&[100, 0, 300, 400, 500, 600]),
            mogn: b"alpha\0beta\0".to_vec(),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        assert_eq!(root.flags, 0x4);
        assert_eq!(root.bounds, ([-1.0, -2.0, -3.0], [4.0, 5.0, 6.0]));
        let names: Vec<Option<&str>> = root.groups.iter().map(|g| g.name.as_deref()).collect();
        assert_eq!(names, [Some("alpha"), Some("beta"), None]);
        let flags: Vec<u32> = root.groups.iter().map(|group| group.flags).collect();
        assert_eq!(flags, [0x8, 0x2000, 0x80]);
        assert_eq!(root.groups[0].bounds, ([-1.0; 3], [1.0; 3]));
    }

    #[test]
    fn root_lod0_fdid_uses_only_the_first_num_groups_entries_and_maps_zero_to_none() {
        let parts = RootParts {
            mohd: mohd(3, 0, 0),
            mogi: mogi(&[(0, -1), (0, -1), (0, -1)]),
            gfid: gfid(&[100, 0, 300, 400, 500, 600]),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        let fdids: Vec<Option<u32>> = root.groups.iter().map(|group| group.lod0_fdid).collect();
        assert_eq!(fdids, [Some(100), None, Some(300)]);
    }

    #[test]
    fn root_lod0_fdid_ignores_slots_beyond_num_groups() {
        let parts = RootParts {
            mohd: mohd(1, 0, 0),
            mogi: mogi(&[(0, -1), (0, -1), (0, -1)]),
            gfid: gfid(&[100, 200, 300]),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        let fdids: Vec<Option<u32>> = root.groups.iter().map(|group| group.lod0_fdid).collect();
        assert_eq!(fdids, [Some(100), None, None]);
    }

    #[test]
    fn root_uses_the_first_chunk_when_a_chunk_repeats() {
        let parts = RootParts {
            modd: modd(&[doodad(0)]),
            names: modi(&[111]),
            ..base_parts()
        };
        let mut bytes = parts.build();
        bytes.extend_from_slice(&chunk("MODD", &modd(&[doodad(0), doodad(0), doodad(0)])));
        let root = parse_root(&bytes);
        assert_eq!(root.doodads.len(), 1);
    }

    #[test]
    fn root_lod0_fdid_is_none_when_gfid_has_no_entry() {
        let parts = RootParts {
            mohd: mohd(3, 0, 0),
            mogi: mogi(&[(0, -1), (0, -1), (0, -1)]),
            gfid: gfid(&[100, 200]),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        assert_eq!(root.groups[2].lod0_fdid, None);
        assert_eq!(root.groups[1].lod0_fdid, Some(200));
    }

    #[test]
    fn root_name_offset_outside_mogn_is_a_format_error() {
        let parts = RootParts {
            mogi: mogi(&[(0, 50)]),
            mogn: b"alpha\0".to_vec(),
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_negative_name_offset_other_than_minus_one_is_a_format_error() {
        let parts = RootParts {
            mogi: mogi(&[(0, -2)]),
            mogn: b"alpha\0".to_vec(),
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_without_mohd_is_a_format_error() {
        let bytes = chunk("MOGI", &mogi(&[(0, -1)]));
        assert_format(parse_wmo_collision_root(&bytes, &limits()));
    }

    #[test]
    fn root_with_a_truncated_chunk_is_a_format_error() {
        let mut bytes = base_parts().build();
        let mut unused = chunk("ZZZZ", &[0; 10]);
        unused.truncate(unused.len() - 3);
        bytes.extend_from_slice(&unused);
        assert_format(parse_wmo_collision_root(&bytes, &limits()));
    }

    #[test]
    fn root_with_a_truncated_chunk_header_is_a_format_error() {
        let mut bytes = base_parts().build();
        bytes.extend_from_slice(&[0; 3]);
        assert_format(parse_wmo_collision_root(&bytes, &limits()));
    }

    #[test]
    fn root_reads_doodad_fields_with_flags_in_the_high_byte() {
        let spec = DoodadSpec {
            name_field: 1,
            flags: 0xA5,
            position: [10.0, 20.0, 30.0],
            rotation: [0.1, 0.2, 0.3, 0.9],
            scale: 2.5,
        };
        let parts = RootParts {
            modd: modd(&[spec]),
            names: modi(&[111, 222]),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        let expected = WmoDoodadDef {
            model: ModelRef::FileDataId(222),
            flags: 0xA5,
            position: [10.0, 20.0, 30.0],
            rotation: [0.1, 0.2, 0.3, 0.9],
            scale: 2.5,
        };
        assert_eq!(root.doodads, [expected]);
    }

    #[test]
    fn root_modi_resolves_the_24_bit_field_to_a_file_data_id() {
        let parts = RootParts {
            modd: modd(&[doodad(1), doodad(0)]),
            names: modi(&[111, 222]),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        let models: Vec<&ModelRef> = root.doodads.iter().map(|d| &d.model).collect();
        assert_eq!(
            models,
            [&ModelRef::FileDataId(222), &ModelRef::FileDataId(111)]
        );
    }

    #[test]
    fn root_modn_resolves_the_24_bit_field_to_a_normalised_path() {
        let parts = RootParts {
            modd: modd(&[doodad(0), doodad(7)]),
            names: modn(b"a\\b.m2\0c.m2\0"),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        assert_eq!(root.doodads[0].model, ModelRef::Path("a/b.m2".to_string()));
        assert_eq!(root.doodads[1].model, ModelRef::Path("c.m2".to_string()));
    }

    #[test]
    fn root_with_both_modi_and_modn_is_a_format_error() {
        let mut names = modi(&[111]);
        names.extend_from_slice(&modn(b"a.m2\0"));
        let parts = RootParts {
            names,
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_doodad_without_modi_or_modn_is_a_format_error() {
        let parts = RootParts {
            modd: modd(&[doodad(0)]),
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_without_doodads_needs_neither_modi_nor_modn() {
        let root = parse_root(&base_parts().build());
        assert!(root.doodads.is_empty());
        assert!(root.doodad_sets.is_empty());
    }

    #[test]
    fn root_modi_index_past_the_array_is_a_format_error() {
        let parts = RootParts {
            modd: modd(&[doodad(2)]),
            names: modi(&[111, 222]),
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_modn_offset_past_the_table_is_a_format_error() {
        let parts = RootParts {
            modd: modd(&[doodad(9)]),
            names: modn(b"a.m2\0"),
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_modi_that_is_not_a_whole_number_of_ids_is_a_format_error() {
        let parts = RootParts {
            modd: modd(&[doodad(0)]),
            names: chunk("MODI", &[1, 2, 3, 4, 5]),
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_doodad_counts_come_from_the_chunk_sizes_not_from_mohd() {
        let parts = RootParts {
            mohd: mohd(1, 0, 99),
            mods: mods(&[("Set_$DefaultGlobal", 0, 2)]),
            modd: modd(&[doodad(0), doodad(1)]),
            names: modi(&[111, 222]),
            ..base_parts()
        };
        let root = parse_root(&parts.build());
        assert_eq!(root.doodads.len(), 2);
        assert_eq!(root.doodad_sets.len(), 1);
    }

    #[test]
    fn root_doodad_set_keeps_its_name_start_and_count() {
        let root = root_with_doodads(&[("Set_$DefaultGlobal", 0, 2), ("Inn", 2, 1)], 3);
        let expected = [
            WmoDoodadSet {
                name: "Set_$DefaultGlobal".to_string(),
                start: 0,
                count: 2,
            },
            WmoDoodadSet {
                name: "Inn".to_string(),
                start: 2,
                count: 1,
            },
        ];
        assert_eq!(root.doodad_sets, expected);
    }

    #[test]
    fn root_modd_length_that_is_not_a_multiple_of_40_is_a_format_error() {
        let mut modd_bytes = modd(&[doodad(0)]);
        modd_bytes.push(0);
        let parts = RootParts {
            modd: modd_bytes,
            names: modi(&[111]),
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_mods_length_that_is_not_a_multiple_of_32_is_a_format_error() {
        let mut mods_bytes = mods(&[("Set", 0, 0)]);
        mods_bytes.push(0);
        let parts = RootParts {
            mods: mods_bytes,
            ..base_parts()
        };
        assert_format(parse_wmo_collision_root(&parts.build(), &limits()));
    }

    #[test]
    fn root_group_count_above_the_limit_fails_naming_wmo_groups() {
        let parts = RootParts {
            mohd: mohd(2, 0, 0),
            mogi: mogi(&[(0, -1), (0, -1)]),
            ..base_parts()
        };
        let tight = ParseLimits {
            max_wmo_groups: 1,
            ..limits()
        };
        assert_limit(
            parse_wmo_collision_root(&parts.build(), &tight),
            "wmo groups",
            2,
            1,
        );
    }

    #[test]
    fn root_doodad_count_above_the_limit_fails_naming_wmo_doodads() {
        let parts = RootParts {
            modd: modd(&[doodad(0), doodad(0)]),
            names: modi(&[111]),
            ..base_parts()
        };
        let tight = ParseLimits {
            max_doodads: 1,
            ..limits()
        };
        assert_limit(
            parse_wmo_collision_root(&parts.build(), &tight),
            "wmo doodads",
            2,
            1,
        );
    }

    #[test]
    fn root_counts_exactly_at_the_limits_are_accepted() {
        let parts = RootParts {
            modd: modd(&[doodad(0)]),
            names: modi(&[111]),
            ..base_parts()
        };
        let exact = ParseLimits {
            max_wmo_groups: 1,
            max_doodads: 1,
            ..limits()
        };
        assert!(parse_wmo_collision_root(&parts.build(), &exact).is_ok());
    }

    #[test]
    fn active_doodads_keeps_set_zero_and_the_selected_set() {
        let sets = [("Global", 0, 2), ("Inn", 2, 1), ("Shop", 3, 3)];
        let root = root_with_doodads(&sets, 6);
        let referenced: BTreeSet<u16> = (0..6).collect();
        let (active, out_of_range) = root.active_doodads(2, &referenced);
        assert_eq!(active, [0, 1, 3, 4, 5]);
        assert!(!out_of_range);
    }

    #[test]
    fn active_doodads_with_an_out_of_range_set_keeps_set_zero_and_reports_it() {
        let sets = [("Global", 0, 2), ("Inn", 2, 1), ("Shop", 3, 3)];
        let root = root_with_doodads(&sets, 6);
        let referenced: BTreeSet<u16> = (0..6).collect();
        let (active, out_of_range) = root.active_doodads(9, &referenced);
        assert_eq!(active, [0, 1]);
        assert!(out_of_range);
        let (_, at_count) = root.active_doodads(3, &referenced);
        assert!(at_count);
    }

    #[test]
    fn active_doodads_set_zero_is_never_out_of_range() {
        let root = root_with_doodads(&[("Global", 0, 2)], 2);
        let referenced: BTreeSet<u16> = (0..2).collect();
        let (active, out_of_range) = root.active_doodads(0, &referenced);
        assert_eq!(active, [0, 1]);
        assert!(!out_of_range);
    }

    #[test]
    fn active_doodads_drops_a_doodad_no_group_references_and_doodads_in_sets_keeps_it() {
        let sets = [("Global", 0, 2), ("Shop", 3, 3)];
        let root = root_with_doodads(&sets, 6);
        let referenced: BTreeSet<u16> = [1, 3].into_iter().collect();
        let (active, _) = root.active_doodads(1, &referenced);
        assert_eq!(active, [1, 3]);
        assert_eq!(root.doodads_in_sets(1), [0, 1, 3, 4, 5]);
    }

    #[test]
    fn active_doodads_lists_an_index_once_when_two_sets_overlap() {
        let sets = [("Global", 0, 3), ("Overlap", 1, 3)];
        let root = root_with_doodads(&sets, 6);
        assert_eq!(root.doodads_in_sets(1), [0, 1, 2, 3]);
    }

    #[test]
    fn active_doodads_without_any_set_is_empty() {
        let root = root_with_doodads(&[], 2);
        let referenced: BTreeSet<u16> = (0..2).collect();
        assert_eq!(root.active_doodads(0, &referenced), (Vec::new(), false));
        assert_eq!(root.active_doodads(1, &referenced), (Vec::new(), true));
    }

    #[test]
    fn doodad_set_range_past_the_doodad_count_keeps_its_stored_start_and_count() {
        let root = root_with_doodads(&[("Global", 0, 5), ("Far", 1, u32::MAX)], 2);
        assert_eq!(root.doodad_sets[0].start, 0);
        assert_eq!(root.doodad_sets[0].count, 5);
        assert_eq!(root.doodad_sets[1].start, 1);
        assert_eq!(root.doodad_sets[1].count, u32::MAX);
        let referenced: BTreeSet<u16> = (0..2).collect();
        assert_eq!(root.active_doodads(1, &referenced).0, [0, 1]);
        assert_eq!(root.doodads_in_sets(1), [0, 1]);
    }

    #[test]
    fn doodad_set_starting_past_the_doodad_count_gives_no_indices() {
        let root = root_with_doodads(&[("Global", 10, 3), ("Max", u32::MAX, u32::MAX)], 2);
        assert!(root.doodads_in_sets(0).is_empty());
        assert!(root.doodads_in_sets(1).is_empty());
    }

    /// Widens `u16` index triples.
    fn widen(triangle: [u16; 3]) -> [u32; 3] {
        [
            u32::from(triangle[0]),
            u32::from(triangle[1]),
            u32::from(triangle[2]),
        ]
    }

    /// Parses the G10 group with the given face attribute chunk.
    fn g10_group(face_chunk: Vec<u8>) -> WmoGroupCollision {
        let subchunks = [movt(&quad()), movi(&eight_triangles()), face_chunk];
        parse_group(&group_file(0, 0, &subchunks))
    }

    /// Checks that exactly faces 0, 1, 5, 6 and 7 of the G10 group were kept.
    fn assert_g10_kept(group: &WmoGroupCollision) {
        assert_eq!(group.face_ids, [0, 1, 5, 6, 7]);
        let all = eight_triangles();
        let expected: Vec<[u32; 3]> = [0, 1, 5, 6, 7].iter().map(|i| widen(all[*i])).collect();
        assert_eq!(group.triangles, expected);
        assert_eq!(group.faces_total, 8);
    }

    /// Builds the G10 `MOPY` faces with the given material for every face.
    fn g10_mopy(material: u8) -> Vec<u8> {
        let faces: Vec<(u8, u8)> = G10_FLAGS.iter().map(|flags| (*flags, material)).collect();
        mopy(&faces)
    }

    #[test]
    fn is_collidable_face_follows_the_l11_rule() {
        let collidable = [0x08, 0x20, 0x48, 0x60, 0x2C, 0x28, 0x0C];
        let not_collidable = [0x00, 0x04, 0x24, 0x10, 0x100, 0x0100 | 0x04];
        for flags in collidable {
            assert!(is_collidable_face(flags), "flags {flags:#x} must collide");
        }
        for flags in not_collidable {
            assert!(!is_collidable_face(flags), "flags {flags:#x} must not");
        }
    }

    #[test]
    fn mopy_keeps_exactly_the_collidable_faces_with_their_face_ids() {
        let group = g10_group(g10_mopy(0));
        assert_g10_kept(&group);
        assert!(!group.both_face_chunks);
    }

    #[test]
    fn mpy2_keeps_the_same_faces_as_mopy() {
        let faces: Vec<(u16, u16)> = G10_FLAGS.iter().map(|f| (u16::from(*f), 0)).collect();
        let group = g10_group(mpy2(&faces));
        assert_g10_kept(&group);
        assert!(!group.both_face_chunks);
    }

    #[test]
    fn mpy2_reads_the_flags_as_a_16_bit_value() {
        let faces = [(0x0100, 0), (0x0108, 0), (0x0120, 0), (0x0124, 0)];
        let subchunks = [movt(&quad()), movi(&eight_triangles()[..4]), mpy2(&faces)];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert_eq!(group.face_ids, [1, 2]);
    }

    #[test]
    fn a_material_of_0xff_changes_nothing() {
        let plain = g10_group(g10_mopy(0));
        let collision_material = g10_group(g10_mopy(0xFF));
        assert_eq!(plain, collision_material);
        let faces: Vec<(u16, u16)> = G10_FLAGS.iter().map(|f| (u16::from(*f), 0xFFFF)).collect();
        assert_g10_kept(&g10_group(mpy2(&faces)));
    }

    #[test]
    fn mopy_decides_when_both_face_chunks_exist_and_sets_both_face_chunks() {
        let all_collide = mopy(&[(0x08, 0); 8]);
        let none_collide = mpy2(&[(0, 0); 8]);
        let subchunks = [
            movt(&quad()),
            movi(&eight_triangles()),
            none_collide,
            all_collide,
        ];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert!(group.both_face_chunks);
        assert_eq!(group.triangles.len(), 8);
    }

    #[test]
    fn movx_without_movi_gives_indices_above_65535_and_sets_used_movx() {
        let vertices = vec![[0.0, 0.0, 0.0]; 70_000];
        let subchunks = [movt(&vertices), movx(&[[0, 1, 69_999]]), mopy(&[(0x08, 0)])];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert!(group.used_movx);
        assert_eq!(group.triangles, [[0, 1, 69_999]]);
    }

    #[test]
    fn movi_wins_over_movx_and_leaves_used_movx_clear() {
        let subchunks = [
            movt(&quad()),
            movx(&[[3, 3, 3]]),
            movi(&[[0, 1, 2]]),
            mopy(&[(0x08, 0)]),
        ];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert!(!group.used_movx);
        assert_eq!(group.triangles, [[0, 1, 2]]);
    }

    #[test]
    fn kept_faces_keep_file_order_and_winding() {
        let subchunks = [
            movt(&quad()),
            movi(&[[3, 2, 0], [2, 1, 0]]),
            mopy(&[(0x08, 0), (0x08, 0)]),
        ];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert_eq!(group.triangles, [[3, 2, 0], [2, 1, 0]]);
        assert_eq!(group.vertices, quad());
    }

    #[test]
    fn dropped_face_does_not_remove_vertices_only_it_references() {
        let subchunks = [
            movt(&quad()),
            movi(&[[3, 2, 0], [2, 1, 0], [0, 1, 3]]),
            mopy(&[(0x08, 0), (0x08, 0), (0x00, 0)]),
        ];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert_eq!(group.triangles, [[3, 2, 0], [2, 1, 0]]);
        assert_eq!(group.face_ids, [0, 1]);
        assert_eq!(group.vertices, quad());
    }

    #[test]
    fn root_keeps_the_first_modi_chunk_when_it_repeats() {
        let parts = RootParts {
            modd: modd(&[doodad(0)]),
            names: modi(&[111]),
            ..base_parts()
        };
        let mut bytes = parts.build();
        bytes.extend_from_slice(&modi(&[222]));
        let root = parse_root(&bytes);
        assert_eq!(root.doodads[0].model, ModelRef::FileDataId(111));
    }

    #[test]
    fn root_keeps_the_first_mods_chunk_when_it_repeats() {
        let parts = RootParts {
            mods: mods(&[("First", 0, 1)]),
            modd: modd(&[doodad(0)]),
            names: modi(&[111]),
            ..base_parts()
        };
        let mut bytes = parts.build();
        bytes.extend_from_slice(&chunk("MODS", &mods(&[("Second", 0, 1), ("Third", 0, 1)])));
        let root = parse_root(&bytes);
        let expected = [WmoDoodadSet {
            name: "First".to_string(),
            start: 0,
            count: 1,
        }];
        assert_eq!(root.doodad_sets, expected);
    }

    #[test]
    fn root_keeps_the_first_modn_chunk_when_it_repeats() {
        let parts = RootParts {
            modd: modd(&[doodad(0)]),
            names: modn(b"first.m2\0"),
            ..base_parts()
        };
        let mut bytes = parts.build();
        bytes.extend_from_slice(&modn(b"second.m2\0"));
        let root = parse_root(&bytes);
        assert_eq!(
            root.doodads[0].model,
            ModelRef::Path("first.m2".to_string())
        );
    }

    #[test]
    fn group_keeps_the_first_mliq_chunk_when_it_repeats() {
        let first = mliq(&flat_liquid([1, 1], 0, 2.0));
        let second = mliq(&flat_liquid([1, 1], 0, 9.0));
        let group = parse_group(&group_file(0x1000, 15, &[first, second]));
        assert_eq!(grid_of(&group).heights, [2.0, 2.0, 2.0, 2.0]);
    }

    #[test]
    fn group_uses_the_first_chunk_when_a_chunk_repeats() {
        let other = vec![[5.0, 5.0, 5.0]; 3];
        let subchunks = [
            movt(&quad()),
            movt(&other),
            movi(&[[0, 1, 2]]),
            mopy(&[(0x08, 0)]),
        ];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert_eq!(group.vertices, quad());
    }

    #[test]
    fn group_keeps_the_first_face_and_index_chunks_when_they_repeat() {
        let subchunks = [
            movt(&quad()),
            movi(&[[0, 1, 2]]),
            movi(&[[3, 2, 1], [3, 2, 0]]),
            mopy(&[(0x08, 0)]),
            mopy(&[(0x00, 0), (0x08, 0)]),
        ];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert_eq!(group.triangles, [[0, 1, 2]]);
        assert_eq!(group.face_ids, [0]);
    }

    #[test]
    fn group_keeps_the_first_mpy2_movx_and_modr_chunks_when_they_repeat() {
        let subchunks = [
            movt(&quad()),
            movx(&[[0, 1, 2]]),
            movx(&[[3, 2, 1], [3, 2, 0]]),
            mpy2(&[(0x08, 0)]),
            mpy2(&[(0x00, 0), (0x08, 0)]),
            modr(&[7]),
            modr(&[8, 9]),
        ];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert_eq!(group.triangles, [[0, 1, 2]]);
        assert_eq!(group.face_ids, [0]);
        assert_eq!(group.doodad_refs, [7]);
    }

    #[test]
    fn root_keeps_the_first_mogi_chunk_when_it_repeats() {
        let parts = RootParts {
            mohd: mohd(1, 0, 0),
            mogi: mogi(&[(0x11, -1)]),
            ..base_parts()
        };
        let mut bytes = parts.build();
        bytes.extend_from_slice(&chunk("MOGI", &mogi(&[(0x99, -1), (0x98, -1)])));
        let root = parse_root(&bytes);
        let flags: Vec<u32> = root.groups.iter().map(|group| group.flags).collect();
        assert_eq!(flags, [0x11]);
    }

    #[test]
    fn root_keeps_the_first_mogn_chunk_when_it_repeats() {
        let parts = RootParts {
            mogi: mogi(&[(0, 0)]),
            mogn: b"alpha\0".to_vec(),
            ..base_parts()
        };
        let mut bytes = parts.build();
        bytes.extend_from_slice(&chunk("MOGN", b"omega\0"));
        let root = parse_root(&bytes);
        assert_eq!(root.groups[0].name.as_deref(), Some("alpha"));
    }

    #[test]
    fn group_header_fields_are_read_from_the_mogp_header() {
        let group = parse_group(&group_file(0x2808, 5, &[]));
        assert_eq!(group.flags, 0x2808);
        assert_eq!(group.group_liquid, 5);
        assert_eq!(group.bounds, ([-1.0, -2.0, -3.0], [4.0, 5.0, 6.0]));
        assert!(group.triangles.is_empty());
        assert_eq!(group.faces_total, 0);
    }

    #[test]
    fn modr_references_are_read_whatever_the_flag_says() {
        let with_flag = group_file(0x800, 0, &[modr(&[3, 1, 2])]);
        let without_flag = group_file(0, 0, &[modr(&[3, 1, 2])]);
        assert_eq!(parse_group(&with_flag).doodad_refs, [3, 1, 2]);
        assert_eq!(parse_group(&without_flag).doodad_refs, [3, 1, 2]);
    }

    #[test]
    fn modr_with_an_odd_length_is_a_format_error() {
        let bytes = group_file(0, 0, &[chunk("MODR", &[1, 2, 3])]);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    #[test]
    fn the_skip_rule_covers_unreachable_antiportal_and_the_antiportal_name() {
        assert!(is_skipped_group(0x80, None));
        assert!(is_skipped_group(0x400_0000, None));
        assert!(is_skipped_group(0, Some("ANTIPORTAL")));
        assert!(is_skipped_group(0, Some("AntiPortal")));
        assert!(is_skipped_group(0x80 | 0x2000, Some("room")));
    }

    #[test]
    fn the_skip_rule_leaves_exterior_interior_and_other_names_alone() {
        assert!(!is_skipped_group(0x8, None));
        assert!(!is_skipped_group(0x2000, None));
        assert!(!is_skipped_group(
            0x8 | 0x2000 | 0x800 | 0x1000,
            Some("room")
        ));
        assert!(!is_skipped_group(0, Some("antiportal_room")));
        assert!(!is_skipped_group(0, Some("")));
    }

    #[test]
    fn liquid_without_the_flag_and_without_mliq_is_none() {
        let group = parse_group(&group_file(0, 15, &[]));
        assert_eq!(group.liquid, WmoGroupLiquid::None);
        assert_eq!(group.group_liquid, 15);
    }

    #[test]
    fn liquid_flag_with_an_active_mliq_is_a_grid() {
        let liquid = mliq(&flat_liquid([1, 1], 0, 2.0));
        let group = parse_group(&group_file(0x1000, 15, &[liquid]));
        assert_eq!(grid_of(&group).tile_flags, [0]);
    }

    #[test]
    fn liquid_flag_without_mliq_is_the_whole_group() {
        let group = parse_group(&group_file(0x1000, 15, &[]));
        assert_eq!(group.liquid, WmoGroupLiquid::WholeGroup);
    }

    #[test]
    fn liquid_active_mliq_without_the_flag_is_still_a_grid() {
        let liquid = mliq(&flat_liquid([1, 1], 0x01, 2.0));
        let group = parse_group(&group_file(0, 15, &[liquid]));
        assert_eq!(grid_of(&group).tile_flags, [0x01]);
    }

    #[test]
    fn liquid_mliq_with_only_absent_tiles_follows_the_flag_rule() {
        let liquid = mliq(&flat_liquid([2, 1], 0x0F, 2.0));
        let flagged = parse_group(&group_file(0x1000, 1, std::slice::from_ref(&liquid)));
        let unflagged = parse_group(&group_file(0, 1, &[liquid]));
        assert_eq!(flagged.liquid, WmoGroupLiquid::WholeGroup);
        assert_eq!(unflagged.liquid, WmoGroupLiquid::None);
    }

    #[test]
    fn liquid_mliq_with_zero_tiles_is_valid_and_follows_the_flag_rule() {
        let spec = LiquidSpec {
            verts: [1, 1],
            tiles: [0, 0],
            corner: [0.0; 3],
            heights: vec![1.0],
            tile_flags: Vec::new(),
        };
        let liquid = mliq(&spec);
        let flagged = parse_group(&group_file(0x1000, 1, std::slice::from_ref(&liquid)));
        let unflagged = parse_group(&group_file(0, 1, &[liquid]));
        assert_eq!(flagged.liquid, WmoGroupLiquid::WholeGroup);
        assert_eq!(unflagged.liquid, WmoGroupLiquid::None);
    }

    #[test]
    #[allow(
        clippy::float_cmp,
        reason = "the corner is stored and read back exactly"
    )]
    fn liquid_grid_keeps_the_header_heights_and_tile_flags_as_stored() {
        let spec = LiquidSpec {
            verts: [4, 3],
            tiles: [3, 2],
            corner: [10.0, 20.0, 5.0],
            heights: (0_u8..12).map(|height| f32::from(height) * 0.5).collect(),
            tile_flags: vec![0x00, 0x01, 0x0F, 0x42, 0x0F, 0x03],
        };
        let group = parse_group(&group_file(0x1000, 1, &[mliq(&spec)]));
        let grid = grid_of(&group);
        assert_eq!(grid.verts, [4, 3]);
        assert_eq!(grid.tiles, [3, 2]);
        assert_eq!(grid.corner, [10.0, 20.0, 5.0]);
        assert_eq!(grid.heights, spec.heights);
        assert_eq!(grid.tile_flags, spec.tile_flags);
        assert_eq!(grid.non_finite_heights, 0);
    }

    #[test]
    fn liquid_zero_height_is_kept() {
        let group = parse_group(&group_file(0, 1, &[mliq(&flat_liquid([1, 1], 0, 0.0))]));
        assert_eq!(grid_of(&group).heights, [0.0; 4]);
    }

    #[test]
    fn liquid_tile_low_nibble_is_the_legacy_type_and_0x0f_is_absent() {
        let mut spec = flat_liquid([4, 1], 0, 1.0);
        spec.tile_flags = vec![0x0F, 0x01, 0x42, 0x3F];
        let group = parse_group(&group_file(0, 1, &[mliq(&spec)]));
        let flags = &grid_of(&group).tile_flags;
        let exists: Vec<bool> = flags.iter().map(|flag| flag & 0x0F != 0x0F).collect();
        let legacy: Vec<u8> = flags.iter().map(|flag| flag & 0x0F).collect();
        assert_eq!(exists, [false, true, true, false]);
        assert_eq!(legacy[1..3], [1, 2]);
    }

    #[test]
    fn liquid_nan_height_deactivates_the_tiles_that_touch_it_and_is_counted() {
        let mut spec = flat_liquid([3, 2], 0, 1.0);
        spec.tile_flags[0] = 0x30;
        spec.heights[5] = f32::NAN;
        let group = parse_group(&group_file(0, 1, &[mliq(&spec)]));
        let grid = grid_of(&group);
        assert_eq!(grid.tile_flags, [0x3F, 0x0F, 0x00, 0x0F, 0x0F, 0x00]);
        assert_eq!(grid.non_finite_heights, 1);
        assert!(grid.heights[5].is_nan());
    }

    #[test]
    fn liquid_corner_and_edge_vertices_touch_fewer_tiles() {
        let mut spec = flat_liquid([3, 2], 0, 1.0);
        spec.heights[0] = f32::INFINITY;
        spec.heights[3] = f32::NEG_INFINITY;
        spec.heights[11] = f32::NAN;
        let group = parse_group(&group_file(0, 1, &[mliq(&spec)]));
        let grid = grid_of(&group);
        assert_eq!(grid.tile_flags, [0x0F, 0x00, 0x0F, 0x00, 0x00, 0x0F]);
        assert_eq!(grid.non_finite_heights, 3);
    }

    #[test]
    fn liquid_mliq_shorter_than_its_header_is_a_format_error() {
        let bytes = group_file(0, 0, &[chunk("MLIQ", &[0; 29])]);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    #[test]
    fn liquid_mliq_shorter_than_its_declared_grid_is_a_format_error() {
        let spec = flat_liquid([2, 2], 0, 1.0);
        let mut truncated = mliq(&spec);
        truncated.pop();
        let payload_len = u32::try_from(truncated.len() - 8).unwrap();
        truncated[4..8].copy_from_slice(&payload_len.to_le_bytes());
        let bytes = group_file(0, 0, &[truncated]);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    #[test]
    fn liquid_vertex_grid_smaller_than_the_tile_grid_is_a_format_error() {
        let spec = LiquidSpec {
            verts: [2, 2],
            tiles: [2, 1],
            corner: [0.0; 3],
            heights: vec![0.0; 4],
            tile_flags: vec![0, 0],
        };
        let bytes = group_file(0, 0, &[mliq(&spec)]);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    #[test]
    fn liquid_huge_declared_grid_is_a_format_error_not_an_allocation() {
        let mut payload = LeWriter::new()
            .u32(u32::MAX)
            .u32(u32::MAX)
            .u32(1)
            .u32(1)
            .vec3([0.0; 3])
            .u16(0)
            .finish();
        payload.extend_from_slice(&[0; 16]);
        let bytes = group_file(0, 0, &[chunk("MLIQ", &payload)]);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    /// Resolves with the root flag `0x4` set and no group flags.
    fn with_root_flag(group_liquid: u32) -> WmoLiquidType {
        resolve_wmo_liquid_type(0x4, 0, group_liquid, None)
    }

    #[test]
    fn liquid_type_with_the_root_flag_cycles_through_13_14_19_20() {
        let expected = [13, 14, 19, 20, 13, 14, 19, 20, 13, 14];
        for (offset, want) in expected.iter().enumerate() {
            let group_liquid = u32::try_from(offset).unwrap() + 1;
            assert_eq!(with_root_flag(group_liquid), WmoLiquidType::Type(*want));
        }
        assert_eq!(with_root_flag(20), WmoLiquidType::Type(20));
    }

    #[test]
    fn liquid_type_with_the_root_flag_and_the_ocean_flag_turns_13_into_14() {
        let ocean = WMO_GROUP_FLAG_OCEAN_NOT_WATER;
        let resolve = |group_liquid| resolve_wmo_liquid_type(0x4, ocean, group_liquid, None);
        assert_eq!(resolve(1), WmoLiquidType::Type(14));
        assert_eq!(resolve(5), WmoLiquidType::Type(14));
        assert_eq!(resolve(2), WmoLiquidType::Type(14));
        assert_eq!(resolve(3), WmoLiquidType::Type(19));
        assert_eq!(resolve(4), WmoLiquidType::Type(20));
    }

    #[test]
    fn liquid_type_with_the_root_flag_uses_ids_from_21_as_they_are() {
        assert_eq!(with_root_flag(21), WmoLiquidType::Type(21));
        assert_eq!(with_root_flag(1000), WmoLiquidType::Type(1000));
    }

    #[test]
    fn liquid_type_without_the_root_flag_and_gl_15_follows_the_first_tile() {
        let resolve = |legacy| resolve_wmo_liquid_type(0, 0, 15, legacy);
        assert_eq!(resolve(Some(1)), WmoLiquidType::Type(14));
        assert_eq!(resolve(Some(2)), WmoLiquidType::Type(19));
        assert_eq!(resolve(Some(3)), WmoLiquidType::Type(20));
        assert_eq!(resolve(Some(0)), WmoLiquidType::Type(13));
        assert_eq!(resolve(Some(4)), WmoLiquidType::Type(13));
        assert_eq!(resolve(None), WmoLiquidType::Type(13));
    }

    #[test]
    fn liquid_type_without_the_root_flag_shifts_other_ids_by_one() {
        let resolve = |group_liquid| resolve_wmo_liquid_type(0, 0, group_liquid, None);
        assert_eq!(resolve(1), WmoLiquidType::Type(14));
        assert_eq!(resolve(2), WmoLiquidType::Type(19));
        assert_eq!(resolve(3), WmoLiquidType::Type(20));
        assert_eq!(resolve(4), WmoLiquidType::Type(13));
        assert_eq!(resolve(14), WmoLiquidType::Type(19));
        assert_eq!(resolve(20), WmoLiquidType::Type(21));
        let ocean = WMO_GROUP_FLAG_OCEAN_NOT_WATER;
        let resolve_ocean = |group_liquid| resolve_wmo_liquid_type(0, ocean, group_liquid, None);
        assert_eq!(resolve_ocean(4), WmoLiquidType::Type(14));
    }

    #[test]
    fn liquid_type_of_a_zero_group_liquid_is_unresolved() {
        assert_eq!(
            resolve_wmo_liquid_type(0x4, 0, 0, None),
            WmoLiquidType::Unresolved
        );
        assert_eq!(
            resolve_wmo_liquid_type(0, 0, 0, Some(1)),
            WmoLiquidType::Unresolved
        );
    }

    #[test]
    fn group_without_a_face_chunk_but_with_triangles_is_a_format_error() {
        let bytes = group_file(0, 0, &[movt(&quad()), movi(&[[0, 1, 2]])]);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    #[test]
    fn group_with_fewer_mopy_faces_than_triangles_is_a_format_error() {
        let subchunks = [
            movt(&quad()),
            movi(&[[0, 1, 2], [0, 2, 3]]),
            mopy(&[(0x08, 0)]),
        ];
        let bytes = group_file(0, 0, &subchunks);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    #[test]
    fn group_with_more_mpy2_faces_than_triangles_is_a_format_error() {
        let subchunks = [
            movt(&quad()),
            movi(&[[0, 1, 2]]),
            mpy2(&[(0x08, 0), (0x08, 0)]),
        ];
        let bytes = group_file(0, 0, &subchunks);
        assert_format(parse_wmo_group_collision(&bytes, &limits()));
    }

    #[test]
    fn group_with_an_empty_movi_has_no_triangles() {
        let group = parse_group(&group_file(0, 0, &[movt(&quad()), movi(&[])]));
        assert!(group.triangles.is_empty());
        assert_eq!(group.faces_total, 0);
        assert_eq!(group.vertices.len(), 4);
    }

    #[test]
    fn group_with_an_empty_movi_and_a_movx_has_no_triangles() {
        let subchunks = [movt(&quad()), movi(&[]), movx(&[[0, 1, 2]])];
        let group = parse_group(&group_file(0, 0, &subchunks));
        assert!(group.triangles.is_empty());
        assert!(!group.used_movx);
    }

    #[test]
    fn group_movi_index_at_the_vertex_count_is_a_format_error_and_one_below_is_valid() {
        let valid = [movt(&quad()), movi(&[[0, 1, 3]]), mopy(&[(0x08, 0)])];
        assert_eq!(
            parse_group(&group_file(0, 0, &valid)).triangles,
            [[0, 1, 3]]
        );
        let invalid = [movt(&quad()), movi(&[[0, 1, 4]]), mopy(&[(0x08, 0)])];
        assert_format(parse_wmo_group_collision(
            &group_file(0, 0, &invalid),
            &limits(),
        ));
    }

    #[test]
    fn group_movx_index_at_the_vertex_count_is_a_format_error() {
        let invalid = [movt(&quad()), movx(&[[0, 1, 4]]), mopy(&[(0x08, 0)])];
        assert_format(parse_wmo_group_collision(
            &group_file(0, 0, &invalid),
            &limits(),
        ));
    }

    #[test]
    fn group_index_past_the_vertices_is_an_error_even_on_a_dropped_face() {
        let invalid = [movt(&quad()), movi(&[[0, 1, 9]]), mopy(&[(0x00, 0)])];
        assert_format(parse_wmo_group_collision(
            &group_file(0, 0, &invalid),
            &limits(),
        ));
    }

    #[test]
    fn group_movt_that_is_not_whole_vertices_is_a_format_error() {
        let bad_vertices = group_file(0, 0, &[chunk("MOVT", &[0; 13])]);
        assert_format(parse_wmo_group_collision(&bad_vertices, &limits()));
    }

    #[test]
    fn group_movi_that_is_not_whole_triangles_is_a_format_error() {
        let faces = mopy(&[(0x08, 0)]);
        let bad_triangles = group_file(0, 0, &[movt(&quad()), chunk("MOVI", &[0; 7]), faces]);
        assert_format(parse_wmo_group_collision(&bad_triangles, &limits()));
    }

    #[test]
    fn group_movx_that_is_not_whole_triangles_is_a_format_error() {
        let faces = mopy(&[(0x08, 0)]);
        let bad_wide = chunk("MOVX", &[0; 13]);
        let bad_wide_triangles = group_file(0, 0, &[movt(&quad()), bad_wide, faces]);
        assert_format(parse_wmo_group_collision(&bad_wide_triangles, &limits()));
    }

    #[test]
    fn group_without_mogp_is_a_format_error() {
        let no_mogp = chunk("MVER", &17u32.to_le_bytes());
        assert_format(parse_wmo_group_collision(&no_mogp, &limits()));
        assert_format(parse_wmo_group_collision(&[], &limits()));
    }

    #[test]
    fn group_with_a_short_mogp_header_is_a_format_error() {
        let short = chunk("MOGP", &[0; 67]);
        assert_format(parse_wmo_group_collision(&short, &limits()));
    }

    #[test]
    fn group_vertex_count_above_the_limit_fails_naming_the_limit() {
        let bytes = group_file(0, 0, &[movt(&quad())]);
        let tight = ParseLimits {
            max_group_vertices: 3,
            ..limits()
        };
        assert_limit(
            parse_wmo_group_collision(&bytes, &tight),
            "wmo group vertices",
            4,
            3,
        );
        let exact = ParseLimits {
            max_group_vertices: 4,
            ..limits()
        };
        assert!(parse_wmo_group_collision(&bytes, &exact).is_ok());
    }

    #[test]
    fn group_face_count_above_the_limit_fails_naming_the_limit() {
        let subchunks = [movt(&quad()), movi(&[[0, 1, 2], [0, 2, 3]])];
        let bytes = group_file(0, 0, &subchunks);
        let tight = ParseLimits {
            max_group_faces: 1,
            ..limits()
        };
        assert_limit(
            parse_wmo_group_collision(&bytes, &tight),
            "wmo group faces",
            2,
            1,
        );
    }

    #[test]
    fn group_movx_face_count_above_the_limit_fails_naming_the_limit() {
        let subchunks = [movt(&quad()), movx(&[[0, 1, 2], [0, 2, 3]])];
        let bytes = group_file(0, 0, &subchunks);
        let tight = ParseLimits {
            max_group_faces: 1,
            ..limits()
        };
        assert_limit(
            parse_wmo_group_collision(&bytes, &tight),
            "wmo group faces",
            2,
            1,
        );
    }

    /// A valid root with every chunk kind, resolving doodad names through `MODI` or `MODN`.
    fn fuzz_root(use_paths: bool) -> Vec<u8> {
        let names = if use_paths {
            modn(b"a\\b.m2\0c.m2\0")
        } else {
            modi(&[111, 222, 333])
        };
        let doodads = if use_paths {
            [doodad(0), doodad(7), doodad(0)]
        } else {
            [doodad(0), doodad(1), doodad(2)]
        };
        RootParts {
            mohd: mohd(3, 0x4, 3),
            mogi: mogi(&[(0x8, 0), (0x2000, 6), (0x80, -1)]),
            gfid: gfid(&[100, 200, 300]),
            mogn: b"alpha\0beta\0".to_vec(),
            mods: mods(&[("Global", 0, 2), ("Inn", 2, 1)]),
            modd: modd(&doodads),
            names,
        }
        .build()
    }

    /// A valid group with `MOVI`, `MOPY`, `MODR` and `MLIQ`, or with `MOVX` and `MPY2`.
    fn fuzz_group(use_movx: bool) -> Vec<u8> {
        if use_movx {
            let faces: Vec<(u16, u16)> = G10_FLAGS.iter().map(|f| (u16::from(*f), 1)).collect();
            let triangles: Vec<[u32; 3]> = eight_triangles().into_iter().map(widen).collect();
            let subchunks = [movt(&quad()), movx(&triangles), mpy2(&faces)];
            return group_file(0x8, 0, &subchunks);
        }
        let mut spec = flat_liquid([3, 2], 0x01, 2.0);
        spec.heights[4] = f32::NAN;
        let subchunks = [
            movt(&quad()),
            movi(&eight_triangles()),
            g10_mopy(1),
            modr(&[1, 2]),
            mliq(&spec),
        ];
        group_file(0x1800, 5, &subchunks)
    }

    #[test]
    fn parse_wmo_collision_root_never_panics_on_mutated_modi_roots() {
        let valid = fuzz_root(false);
        assert!(parse_wmo_collision_root(&valid, &limits()).is_ok());
        assert_never_panics("parse_wmo_collision_root", 0x51, 10_000, &valid, |bytes| {
            parse_wmo_collision_root(bytes, &limits())
        });
    }

    #[test]
    fn parse_wmo_collision_root_never_panics_on_mutated_modn_roots() {
        let valid = fuzz_root(true);
        assert!(parse_wmo_collision_root(&valid, &limits()).is_ok());
        assert_never_panics("parse_wmo_collision_root", 0x52, 10_000, &valid, |bytes| {
            parse_wmo_collision_root(bytes, &limits())
        });
    }

    #[test]
    fn parse_wmo_group_collision_never_panics_on_mutated_movi_groups() {
        let valid = fuzz_group(false);
        assert!(parse_wmo_group_collision(&valid, &limits()).is_ok());
        assert_never_panics("parse_wmo_group_collision", 0x61, 10_000, &valid, |bytes| {
            parse_wmo_group_collision(bytes, &limits())
        });
    }

    #[test]
    fn parse_wmo_group_collision_never_panics_on_mutated_movx_groups() {
        let valid = fuzz_group(true);
        assert!(parse_wmo_group_collision(&valid, &limits()).is_ok());
        assert_never_panics("parse_wmo_group_collision", 0x62, 10_000, &valid, |bytes| {
            parse_wmo_group_collision(bytes, &limits())
        });
    }
}
