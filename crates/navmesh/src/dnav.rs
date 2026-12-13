//! Parse of one Detour tile (`DNAV` v7, polyref64 layout): the fallback for the library accessors that read the
//! detail mesh, the polygon edges and the off-mesh connections of a baked tile.
//!
//! The layout is the upstream Detour tile layout that the library pin writes: a 100-byte header, then the sections
//! vertices, polygons, links, detail meshes, detail vertices, detail triangles, bounding-volume tree and off-mesh
//! connections, each padded to 4 bytes. The link section is 16 bytes per link because the build uses 64-bit
//! polygon references. The links and the tree are skipped: they are scratch the library rebuilds.

use crate::error::NavError;

/// `DNAV` as the big-endian packed integer the library writes.
const DNAV_MAGIC: i32 = 0x444e_4156;
/// Tile data version of the pin.
const DNAV_VERSION: i32 = 7;
/// Size of the tile header in bytes.
pub(crate) const HEADER_SIZE: usize = 100;
/// Size of one polygon in bytes.
const POLY_SIZE: usize = 32;
/// Size of one link in bytes with 64-bit polygon references.
const LINK_SIZE: usize = 16;
/// Size of one detail mesh entry in bytes.
const DETAIL_MESH_SIZE: usize = 12;
/// Size of one bounding-volume tree node in bytes.
const BV_NODE_SIZE: usize = 16;
/// Size of one off-mesh connection in bytes.
const OFF_MESH_SIZE: usize = 36;
/// Vertices a polygon can hold.
const VERTS_PER_POLY: usize = 6;
/// Size of the optional provenance trailer that follows the sections.
const TRAILER_SIZE: usize = 12;
/// Tag that starts the provenance trailer.
const TRAILER_TAG: &[u8; 4] = b"NRFL";

/// Rounds `n` up to a multiple of 4, `None` on overflow.
pub(crate) fn align4(n: usize) -> Option<usize> {
    n.checked_add(3).map(|v| v & !3)
}

/// A bounds-checked little-endian reader over a byte slice; every read fails with `Truncated` instead of panicking.
pub(crate) struct Cursor<'a> {
    /// The bytes read.
    bytes: &'a [u8],
    /// Offset of the next read.
    at: usize,
}

impl<'a> Cursor<'a> {
    /// A cursor over `bytes` that starts at `at`.
    pub(crate) fn new(bytes: &'a [u8], at: usize) -> Self {
        Self { bytes, at }
    }

    /// Moves the cursor to `at`.
    pub(crate) fn seek(&mut self, at: usize) {
        self.at = at;
    }

    /// The next `N` bytes.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than `N` bytes remain.
    fn take<const N: usize>(&mut self) -> Result<[u8; N], NavError> {
        let end = self.at.checked_add(N).ok_or(NavError::Truncated)?;
        let slice = self.bytes.get(self.at..end).ok_or(NavError::Truncated)?;
        let array: [u8; N] = slice.try_into().map_err(|_| NavError::Truncated)?;
        self.at = end;
        Ok(array)
    }

    /// Reads one byte.
    ///
    /// # Errors
    /// `NavError::Truncated` at the end of the input.
    pub(crate) fn u8(&mut self) -> Result<u8, NavError> {
        Ok(self.take::<1>()?[0])
    }

    /// Reads a little-endian `u16`.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than 2 bytes remain.
    pub(crate) fn u16(&mut self) -> Result<u16, NavError> {
        Ok(u16::from_le_bytes(self.take()?))
    }

    /// Reads a little-endian `u32`.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than 4 bytes remain.
    pub(crate) fn u32(&mut self) -> Result<u32, NavError> {
        Ok(u32::from_le_bytes(self.take()?))
    }

    /// Reads a little-endian `i32`.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than 4 bytes remain.
    pub(crate) fn i32(&mut self) -> Result<i32, NavError> {
        Ok(i32::from_le_bytes(self.take()?))
    }

    /// Reads a little-endian `u64`.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than 8 bytes remain.
    pub(crate) fn u64(&mut self) -> Result<u64, NavError> {
        Ok(u64::from_le_bytes(self.take()?))
    }

    /// Reads a little-endian `f32`.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than 4 bytes remain.
    pub(crate) fn f32(&mut self) -> Result<f32, NavError> {
        Ok(f32::from_le_bytes(self.take()?))
    }

    /// Reads `N` bytes.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than `N` bytes remain.
    pub(crate) fn array<const N: usize>(&mut self) -> Result<[u8; N], NavError> {
        self.take()
    }

    /// Reads three little-endian `f32`.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than 12 bytes remain.
    fn vec3(&mut self) -> Result<[f32; 3], NavError> {
        Ok([self.f32()?, self.f32()?, self.f32()?])
    }
}

/// The header of a Detour tile (`dtMeshHeader`).
#[allow(dead_code, reason = "used by navmesh-bake")]
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct DnavHeader {
    /// Tile column of the tile grid.
    pub(crate) x: i32,
    /// Tile row of the tile grid.
    pub(crate) y: i32,
    /// Tile layer.
    pub(crate) layer: i32,
    /// User id of the tile.
    pub(crate) user_id: u32,
    /// Polygons, ground and off-mesh.
    pub(crate) poly_count: u32,
    /// Vertices of the navmesh.
    pub(crate) vert_count: u32,
    /// Entries of the link pool.
    pub(crate) max_link_count: u32,
    /// Detail mesh entries, one per ground polygon.
    pub(crate) detail_mesh_count: u32,
    /// Detail vertices.
    pub(crate) detail_vert_count: u32,
    /// Detail triangles.
    pub(crate) detail_tri_count: u32,
    /// Nodes of the bounding-volume tree.
    pub(crate) bv_node_count: u32,
    /// Off-mesh connections.
    pub(crate) off_mesh_con_count: u32,
    /// Index of the first off-mesh polygon.
    pub(crate) off_mesh_base: u32,
    /// Agent height the tile was baked for, in yards.
    pub(crate) walkable_height: f32,
    /// Agent radius the tile was baked for, in yards.
    pub(crate) walkable_radius: f32,
    /// Agent climb the tile was baked for, in yards.
    pub(crate) walkable_climb: f32,
    /// Lower corner of the tile bounds in the library frame.
    pub(crate) bmin: [f32; 3],
    /// Upper corner of the tile bounds in the library frame.
    pub(crate) bmax: [f32; 3],
    /// Quantisation factor of the bounding-volume tree.
    pub(crate) bv_quant_factor: f32,
}

/// One polygon of a tile (`dtPoly`).
#[allow(dead_code, reason = "used by navmesh-bake")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DnavPoly {
    /// First link of the polygon in the link pool.
    pub(crate) first_link: u32,
    /// Vertex indices; only the first `vert_count` are used.
    pub(crate) verts: [u16; VERTS_PER_POLY],
    /// Neighbour per edge: 0 none, `index + 1` inside the tile, `0x8000 | side` on a tile border.
    pub(crate) neis: [u16; VERTS_PER_POLY],
    /// User flags.
    pub(crate) flags: u16,
    /// Number of vertices.
    pub(crate) vert_count: u8,
    /// Area id, the low 6 bits of the packed byte.
    pub(crate) area: u8,
    /// Polygon type, the high 2 bits of the packed byte: 0 ground, 1 off-mesh.
    pub(crate) kind: u8,
}

/// The detail mesh of one polygon (`dtPolyDetail`).
#[allow(dead_code, reason = "used by navmesh-bake")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DnavDetailMesh {
    /// First detail vertex of the polygon.
    pub(crate) vert_base: u32,
    /// First detail triangle of the polygon.
    pub(crate) tri_base: u32,
    /// Detail vertices of the polygon.
    pub(crate) vert_count: u8,
    /// Detail triangles of the polygon.
    pub(crate) tri_count: u8,
}

/// One off-mesh connection of a tile (`dtOffMeshConnection`).
#[allow(dead_code, reason = "used by navmesh-bake")]
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct DnavOffMesh {
    /// Start and end points, `[x0, y0, z0, x1, y1, z1]` in the library frame.
    pub(crate) pos: [f32; 6],
    /// Endpoint radius in yards.
    pub(crate) rad: f32,
    /// Index of the polygon that stands for the connection.
    pub(crate) poly: u16,
    /// Connection flags.
    pub(crate) flags: u8,
    /// Tile side the end point lies on, or 0xff.
    pub(crate) side: u8,
    /// User id of the connection.
    pub(crate) user_id: u32,
}

/// A parsed Detour tile without its link pool and bounding-volume tree.
#[allow(dead_code, reason = "used by navmesh-bake")]
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct DnavTile {
    /// The header.
    pub(crate) header: DnavHeader,
    /// Vertices, `[x, y, z]` in the library frame.
    pub(crate) verts: Vec<[f32; 3]>,
    /// Polygons.
    pub(crate) polys: Vec<DnavPoly>,
    /// Detail meshes.
    pub(crate) detail_meshes: Vec<DnavDetailMesh>,
    /// Detail vertices.
    pub(crate) detail_verts: Vec<[f32; 3]>,
    /// Detail triangles: three vertex indices and the edge flags.
    pub(crate) detail_tris: Vec<[u8; 4]>,
    /// Off-mesh connections.
    pub(crate) off_mesh_cons: Vec<DnavOffMesh>,
}

/// A header count as `u32`, rejecting a negative one.
fn count(value: i32) -> Result<u32, NavError> {
    u32::try_from(value).map_err(|_| NavError::BadLayout("dnav negative count"))
}

/// The byte size of a section of `n` entries of `size` bytes, padded to 4.
fn section(n: u32, size: usize) -> Result<usize, NavError> {
    let entries = usize::try_from(n).map_err(|_| NavError::BadLayout("dnav section size"))?;
    let raw = entries
        .checked_mul(size)
        .ok_or(NavError::BadLayout("dnav section size"))?;
    align4(raw).ok_or(NavError::BadLayout("dnav section size"))
}

/// Sizes of the eight sections in layout order.
fn section_sizes(h: &DnavHeader) -> Result<[usize; 8], NavError> {
    Ok([
        section(h.vert_count, 12)?,
        section(h.poly_count, POLY_SIZE)?,
        section(h.max_link_count, LINK_SIZE)?,
        section(h.detail_mesh_count, DETAIL_MESH_SIZE)?,
        section(h.detail_vert_count, 12)?,
        section(h.detail_tri_count, 4)?,
        section(h.bv_node_count, BV_NODE_SIZE)?,
        section(h.off_mesh_con_count, OFF_MESH_SIZE)?,
    ])
}

/// Reads and checks the header of a tile and that its sections fit `bytes`.
///
/// The bytes after the sections must be absent or the 12-byte provenance trailer the library may add.
///
/// # Errors
/// `NavError::Truncated` when the header or a section does not fit `bytes`; `NavError::BadLayout` for a wrong
/// magic or version, a negative count, a section size that overflows or bytes after the sections.
pub(crate) fn read_dnav_header(bytes: &[u8]) -> Result<DnavHeader, NavError> {
    let mut c = Cursor::new(bytes, 0);
    let magic = c.i32()?;
    if magic != DNAV_MAGIC {
        return Err(NavError::BadLayout("dnav magic"));
    }
    let version = c.i32()?;
    if version != DNAV_VERSION {
        return Err(NavError::BadLayout("dnav version"));
    }
    let x = c.i32()?;
    let y = c.i32()?;
    let layer = c.i32()?;
    let user_id = c.u32()?;
    let poly_count = count(c.i32()?)?;
    let vert_count = count(c.i32()?)?;
    let max_link_count = count(c.i32()?)?;
    let detail_mesh_count = count(c.i32()?)?;
    let detail_vert_count = count(c.i32()?)?;
    let detail_tri_count = count(c.i32()?)?;
    let bv_node_count = count(c.i32()?)?;
    let off_mesh_con_count = count(c.i32()?)?;
    let off_mesh_base = count(c.i32()?)?;
    let header = DnavHeader {
        x,
        y,
        layer,
        user_id,
        poly_count,
        vert_count,
        max_link_count,
        detail_mesh_count,
        detail_vert_count,
        detail_tri_count,
        bv_node_count,
        off_mesh_con_count,
        off_mesh_base,
        walkable_height: c.f32()?,
        walkable_radius: c.f32()?,
        walkable_climb: c.f32()?,
        bmin: c.vec3()?,
        bmax: c.vec3()?,
        bv_quant_factor: c.f32()?,
    };

    let mut total = HEADER_SIZE;
    for size in section_sizes(&header)? {
        total = total
            .checked_add(size)
            .ok_or(NavError::BadLayout("dnav section size"))?;
    }
    if bytes.len() < total {
        return Err(NavError::Truncated);
    }
    let tail = bytes.get(total..).ok_or(NavError::Truncated)?;
    let has_trailer = tail.len() == TRAILER_SIZE && tail.starts_with(TRAILER_TAG);
    if !tail.is_empty() && !has_trailer {
        return Err(NavError::BadLayout("dnav trailing bytes"));
    }
    Ok(header)
}

/// Parses a whole tile: header, vertices, polygons, detail meshes, detail vertices, detail triangles and off-mesh
/// connections. The link pool and the bounding-volume tree are skipped.
///
/// Allocations are bounded by `bytes.len()` because the header is checked against it first.
///
/// # Errors
/// The errors of [`read_dnav_header`]; `NavError::Truncated` cannot happen after it passes.
#[allow(dead_code, reason = "used by navmesh-bake")]
pub(crate) fn parse_dnav(bytes: &[u8]) -> Result<DnavTile, NavError> {
    let header = read_dnav_header(bytes)?;
    let sizes = section_sizes(&header)?;
    let [
        verts_size,
        polys_size,
        links_size,
        detail_meshes_size,
        detail_verts_size,
        detail_tris_size,
        bv_size,
        _,
    ] = sizes;

    let mut c = Cursor::new(bytes, HEADER_SIZE);
    let verts = read_vec3s(&mut c, header.vert_count)?;

    let polys_at = HEADER_SIZE + verts_size;
    c.seek(polys_at);
    let mut polys = Vec::new();
    for _ in 0..header.poly_count {
        polys.push(read_poly(&mut c)?);
    }

    let detail_meshes_at = polys_at + polys_size + links_size;
    c.seek(detail_meshes_at);
    let mut detail_meshes = Vec::new();
    for _ in 0..header.detail_mesh_count {
        let vert_base = c.u32()?;
        let tri_base = c.u32()?;
        let vert_count = c.u8()?;
        let tri_count = c.u8()?;
        c.u16()?;
        detail_meshes.push(DnavDetailMesh {
            vert_base,
            tri_base,
            vert_count,
            tri_count,
        });
    }

    let detail_verts_at = detail_meshes_at + detail_meshes_size;
    c.seek(detail_verts_at);
    let detail_verts = read_vec3s(&mut c, header.detail_vert_count)?;

    let detail_tris_at = detail_verts_at + detail_verts_size;
    c.seek(detail_tris_at);
    let mut detail_tris = Vec::new();
    for _ in 0..header.detail_tri_count {
        detail_tris.push(c.array::<4>()?);
    }

    let off_mesh_at = detail_tris_at + detail_tris_size + bv_size;
    c.seek(off_mesh_at);
    let mut off_mesh_cons = Vec::new();
    for _ in 0..header.off_mesh_con_count {
        let mut pos = [0.0f32; 6];
        for slot in &mut pos {
            *slot = c.f32()?;
        }
        off_mesh_cons.push(DnavOffMesh {
            pos,
            rad: c.f32()?,
            poly: c.u16()?,
            flags: c.u8()?,
            side: c.u8()?,
            user_id: c.u32()?,
        });
    }

    Ok(DnavTile {
        header,
        verts,
        polys,
        detail_meshes,
        detail_verts,
        detail_tris,
        off_mesh_cons,
    })
}

/// Reads `n` vectors of three `f32`.
fn read_vec3s(c: &mut Cursor<'_>, n: u32) -> Result<Vec<[f32; 3]>, NavError> {
    let mut out = Vec::new();
    for _ in 0..n {
        out.push(c.vec3()?);
    }
    Ok(out)
}

/// Reads one polygon.
fn read_poly(c: &mut Cursor<'_>) -> Result<DnavPoly, NavError> {
    let first_link = c.u32()?;
    let mut verts = [0u16; VERTS_PER_POLY];
    for slot in &mut verts {
        *slot = c.u16()?;
    }
    let mut neis = [0u16; VERTS_PER_POLY];
    for slot in &mut neis {
        *slot = c.u16()?;
    }
    let flags = c.u16()?;
    let vert_count = c.u8()?;
    let packed = c.u8()?;
    Ok(DnavPoly {
        first_link,
        verts,
        neis,
        flags,
        vert_count,
        area: packed & 0x3f,
        kind: packed >> 6,
    })
}

/// Hand-built tiles for the tests of this crate.
#[cfg(test)]
pub(crate) mod test_support {
    use super::{
        BV_NODE_SIZE, DETAIL_MESH_SIZE, DNAV_MAGIC, DNAV_VERSION, HEADER_SIZE, LINK_SIZE,
        OFF_MESH_SIZE, POLY_SIZE,
    };

    /// Entry counts of a hand-built tile.
    #[derive(Clone, Copy, Debug, Default)]
    pub(crate) struct TileShape {
        /// Tile column.
        pub(crate) x: i32,
        /// Tile row.
        pub(crate) y: i32,
        /// Polygons.
        pub(crate) polys: u32,
        /// Vertices.
        pub(crate) verts: u32,
        /// Link pool entries.
        pub(crate) links: u32,
        /// Detail meshes.
        pub(crate) detail_meshes: u32,
        /// Detail vertices.
        pub(crate) detail_verts: u32,
        /// Detail triangles.
        pub(crate) detail_tris: u32,
        /// Bounding-volume tree nodes.
        pub(crate) bv_nodes: u32,
        /// Off-mesh connections.
        pub(crate) off_mesh: u32,
    }

    /// Appends `value` as little-endian bytes after the existing bytes.
    fn put_i32(out: &mut Vec<u8>, value: i32) {
        out.extend_from_slice(&value.to_le_bytes());
    }

    /// The byte length of a section of `n` entries of `size` bytes, padded to 4.
    fn padded(n: u32, size: usize) -> usize {
        let raw = usize::try_from(n).unwrap() * size;
        (raw + 3) & !3
    }

    /// A tile with the header of `shape` and every section zero-filled.
    pub(crate) fn blank_tile(shape: &TileShape) -> Vec<u8> {
        let count = |n: u32| i32::try_from(n).unwrap();
        let mut out = Vec::new();
        put_i32(&mut out, DNAV_MAGIC);
        put_i32(&mut out, DNAV_VERSION);
        put_i32(&mut out, shape.x);
        put_i32(&mut out, shape.y);
        put_i32(&mut out, 0);
        put_i32(&mut out, 0);
        put_i32(&mut out, count(shape.polys));
        put_i32(&mut out, count(shape.verts));
        put_i32(&mut out, count(shape.links));
        put_i32(&mut out, count(shape.detail_meshes));
        put_i32(&mut out, count(shape.detail_verts));
        put_i32(&mut out, count(shape.detail_tris));
        put_i32(&mut out, count(shape.bv_nodes));
        put_i32(&mut out, count(shape.off_mesh));
        put_i32(&mut out, count(shape.polys - shape.off_mesh));
        out.resize(HEADER_SIZE, 0);
        let sections = padded(shape.verts, 12)
            + padded(shape.polys, POLY_SIZE)
            + padded(shape.links, LINK_SIZE)
            + padded(shape.detail_meshes, DETAIL_MESH_SIZE)
            + padded(shape.detail_verts, 12)
            + padded(shape.detail_tris, 4)
            + padded(shape.bv_nodes, BV_NODE_SIZE)
            + padded(shape.off_mesh, OFF_MESH_SIZE);
        out.resize(HEADER_SIZE + sections, 0);
        out
    }

    /// A zero-filled tile for the tile grid cell `(x, y)` that holds `polys` polygons.
    pub(crate) fn tile_with_polys(x: i32, y: i32, polys: u32) -> Vec<u8> {
        blank_tile(&TileShape {
            x,
            y,
            polys,
            ..TileShape::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{TileShape, blank_tile};
    use super::{HEADER_SIZE, NavError, parse_dnav, read_dnav_header};

    /// Overwrites `bytes` at `at` with `value`.
    fn patch(bytes: &mut [u8], at: usize, value: &[u8]) {
        bytes[at..at + value.len()].copy_from_slice(value);
    }

    /// A tile with 2 vertices, 2 polygons (one ground, one off-mesh), 1 link slot, 1 detail mesh, 3 detail
    /// vertices, 1 detail triangle, 1 tree node and 1 off-mesh connection, each field set to a distinct value.
    fn rich_tile() -> Vec<u8> {
        let shape = TileShape {
            x: 17,
            y: 23,
            polys: 2,
            verts: 2,
            links: 1,
            detail_meshes: 1,
            detail_verts: 3,
            detail_tris: 1,
            bv_nodes: 1,
            off_mesh: 1,
        };
        let mut b = blank_tile(&shape);
        patch(&mut b, 20, &7u32.to_le_bytes());
        patch(&mut b, 60, &1.5f32.to_le_bytes());
        patch(&mut b, 64, &0.25f32.to_le_bytes());
        patch(&mut b, 68, &0.75f32.to_le_bytes());
        patch(&mut b, 72, &(-1.0f32).to_le_bytes());
        patch(&mut b, 84, &9.0f32.to_le_bytes());
        patch(&mut b, 96, &32.5f32.to_le_bytes());

        let verts_at = HEADER_SIZE;
        patch(&mut b, verts_at, &1.0f32.to_le_bytes());
        patch(&mut b, verts_at + 4, &2.0f32.to_le_bytes());
        patch(&mut b, verts_at + 8, &3.0f32.to_le_bytes());
        patch(&mut b, verts_at + 12, &4.0f32.to_le_bytes());
        patch(&mut b, verts_at + 16, &5.0f32.to_le_bytes());
        patch(&mut b, verts_at + 20, &6.0f32.to_le_bytes());

        let poly0 = verts_at + 24;
        patch(&mut b, poly0, &11u32.to_le_bytes());
        patch(&mut b, poly0 + 4, &0u16.to_le_bytes());
        patch(&mut b, poly0 + 6, &1u16.to_le_bytes());
        patch(&mut b, poly0 + 16, &0x8003u16.to_le_bytes());
        patch(&mut b, poly0 + 18, &2u16.to_le_bytes());
        patch(&mut b, poly0 + 28, &0x0102u16.to_le_bytes());
        b[poly0 + 30] = 3;
        // Area 5, type 0.
        b[poly0 + 31] = 5;
        let poly1 = poly0 + 32;
        patch(&mut b, poly1, &0xffff_ffffu32.to_le_bytes());
        b[poly1 + 30] = 2;
        // Area 7, type 1 (off-mesh).
        b[poly1 + 31] = (1 << 6) | 7;

        let links_at = poly1 + 32;
        let detail_meshes_at = links_at + 16;
        patch(&mut b, detail_meshes_at, &1u32.to_le_bytes());
        patch(&mut b, detail_meshes_at + 4, &2u32.to_le_bytes());
        b[detail_meshes_at + 8] = 4;
        b[detail_meshes_at + 9] = 6;

        let detail_verts_at = detail_meshes_at + 12;
        patch(&mut b, detail_verts_at + 24, &8.5f32.to_le_bytes());
        let detail_tris_at = detail_verts_at + 36;
        patch(&mut b, detail_tris_at, &[1, 2, 0, 0x15]);

        let off_mesh_at = detail_tris_at + 4 + 16;
        patch(&mut b, off_mesh_at, &10.0f32.to_le_bytes());
        patch(&mut b, off_mesh_at + 20, &15.0f32.to_le_bytes());
        patch(&mut b, off_mesh_at + 24, &0.5f32.to_le_bytes());
        patch(&mut b, off_mesh_at + 28, &1u16.to_le_bytes());
        b[off_mesh_at + 30] = 0xa8;
        b[off_mesh_at + 31] = 0xff;
        patch(&mut b, off_mesh_at + 32, &99u32.to_le_bytes());
        b
    }

    #[allow(clippy::float_cmp, reason = "exact bytes round-trip")]
    #[test]
    fn parse_returns_every_field_it_reads() {
        let bytes = rich_tile();
        let tile = parse_dnav(&bytes).unwrap();

        let h = tile.header;
        assert_eq!((h.x, h.y, h.layer, h.user_id), (17, 23, 0, 7));
        assert_eq!((h.poly_count, h.vert_count, h.max_link_count), (2, 2, 1));
        assert_eq!(
            (h.detail_mesh_count, h.detail_vert_count, h.detail_tri_count),
            (1, 3, 1)
        );
        assert_eq!(
            (h.bv_node_count, h.off_mesh_con_count, h.off_mesh_base),
            (1, 1, 1)
        );
        assert_eq!(
            (h.walkable_height, h.walkable_radius, h.walkable_climb),
            (1.5, 0.25, 0.75)
        );
        assert_eq!((h.bmin[0], h.bmax[0], h.bv_quant_factor), (-1.0, 9.0, 32.5));

        assert_eq!(tile.verts, vec![[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]]);

        let p0 = tile.polys[0];
        assert_eq!(p0.first_link, 11);
        assert_eq!(p0.verts[..2], [0, 1]);
        assert_eq!(p0.neis[..2], [0x8003, 2]);
        assert_eq!(
            (p0.flags, p0.vert_count, p0.area, p0.kind),
            (0x0102, 3, 5, 0)
        );
        let p1 = tile.polys[1];
        assert_eq!(
            (p1.first_link, p1.vert_count, p1.area, p1.kind),
            (u32::MAX, 2, 7, 1)
        );

        let d = tile.detail_meshes[0];
        assert_eq!(
            (d.vert_base, d.tri_base, d.vert_count, d.tri_count),
            (1, 2, 4, 6)
        );
        assert_eq!(tile.detail_verts.len(), 3);
        assert_eq!(tile.detail_verts[2], [8.5, 0.0, 0.0]);
        assert_eq!(tile.detail_tris, vec![[1, 2, 0, 0x15]]);

        let o = tile.off_mesh_cons[0];
        assert_eq!((o.pos[0], o.pos[5], o.rad), (10.0, 15.0, 0.5));
        assert_eq!((o.poly, o.flags, o.side, o.user_id), (1, 0xa8, 0xff, 99));
    }

    #[test]
    fn header_read_accepts_the_provenance_trailer() {
        let mut bytes = rich_tile();
        bytes.extend_from_slice(b"NRFL");
        bytes.extend_from_slice(&[0; 8]);
        assert!(read_dnav_header(&bytes).is_ok());
    }

    #[test]
    fn header_read_rejects_other_trailing_bytes() {
        let mut bytes = rich_tile();
        bytes.push(0);
        assert!(matches!(
            read_dnav_header(&bytes),
            Err(NavError::BadLayout("dnav trailing bytes"))
        ));
    }

    #[test]
    fn header_read_rejects_wrong_magic_and_version() {
        let mut bytes = rich_tile();
        bytes[0] ^= 1;
        assert!(matches!(
            read_dnav_header(&bytes),
            Err(NavError::BadLayout("dnav magic"))
        ));
        let mut bytes = rich_tile();
        bytes[4] = 6;
        assert!(matches!(
            read_dnav_header(&bytes),
            Err(NavError::BadLayout("dnav version"))
        ));
    }

    #[test]
    fn header_read_rejects_short_input_and_missing_sections() {
        let bytes = rich_tile();
        assert!(matches!(
            read_dnav_header(&bytes[..HEADER_SIZE - 1]),
            Err(NavError::Truncated)
        ));
        assert!(matches!(
            read_dnav_header(&bytes[..bytes.len() - 1]),
            Err(NavError::Truncated)
        ));
    }

    #[test]
    fn header_read_rejects_negative_and_oversized_counts() {
        let mut bytes = rich_tile();
        patch(&mut bytes, 24, &(-1i32).to_le_bytes());
        assert!(matches!(
            read_dnav_header(&bytes),
            Err(NavError::BadLayout("dnav negative count"))
        ));
        let mut bytes = rich_tile();
        patch(&mut bytes, 24, &i32::MAX.to_le_bytes());
        patch(&mut bytes, 28, &i32::MAX.to_le_bytes());
        assert!(matches!(read_dnav_header(&bytes), Err(NavError::Truncated)));
    }
}
