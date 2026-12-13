//! Terrain triangles, impassable bands and hole chunks of the collision gather.
//!
//! A chunk emits the fan triangles of its non-hole cells whose horizontal AABB meets the request box, each with a
//! source record. Chunks are never welded to each other. Chunks with the impassable tag (`MCNK` flag `0x2`) keep all
//! their triangles: the tag only marks the source and adds a band to the output.

use wowread::WowReadError;
use wowread::adt_terrain::{AdtTerrain, TerrainChunk, chunk_triangles, grid_offset};
use wowread::world_frame::{AdtCoord, CHUNK_YD, HorizontalBox};

use super::{CollisionError, HoleChunk, ImpassableChunk, TriangleSource, narrow_f32};

/// Chunks per ADT side.
const CHUNKS_PER_SIDE: u8 = 16;

/// Chunks per ADT.
const CHUNK_COUNT: usize = 256;

/// Grid vertices per chunk.
const GRID_VERTICES: usize = 145;

/// Marks a grid vertex that has no output vertex yet.
const NO_VERTEX: u32 = u32::MAX;

/// The 256 chunks of one ADT, indexed by `IndexY * 16 + IndexX`.
pub(crate) struct TerrainTile<'a> {
    /// The ADT the chunks belong to.
    pub(crate) tile: AdtCoord,
    /// The chunks in index order.
    chunks: Vec<&'a TerrainChunk>,
}

impl<'a> TerrainTile<'a> {
    /// Indexes the chunks of one ADT.
    ///
    /// # Arguments
    ///
    /// * `tile` - The ADT coordinate.
    /// * `terrain` - The parsed terrain.
    ///
    /// # Returns
    ///
    /// The chunks ordered by `IndexY * 16 + IndexX`.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::Adt`] with a format error when the terrain does not hold exactly one chunk for each
    /// of the 256 `(IndexX, IndexY)` pairs.
    pub(crate) fn new(tile: AdtCoord, terrain: &'a AdtTerrain) -> Result<Self, CollisionError> {
        let mut slots: Vec<Option<&'a TerrainChunk>> = vec![None; CHUNK_COUNT];
        for chunk in &terrain.chunks {
            let is_in_grid = chunk.index_x < CHUNKS_PER_SIDE && chunk.index_y < CHUNKS_PER_SIDE;
            if !is_in_grid {
                return Err(terrain_error(
                    tile,
                    format!(
                        "chunk index ({}, {}) is outside 0..16",
                        chunk.index_x, chunk.index_y
                    ),
                ));
            }
            let position = usize::from(chunk.index_y) * 16 + usize::from(chunk.index_x);
            if slots[position].replace(chunk).is_some() {
                return Err(terrain_error(
                    tile,
                    format!("chunk ({}, {}) appears twice", chunk.index_x, chunk.index_y),
                ));
            }
        }
        let chunks: Vec<&'a TerrainChunk> = slots.into_iter().flatten().collect();
        if chunks.len() != CHUNK_COUNT {
            return Err(terrain_error(
                tile,
                format!("terrain holds {} chunks, expected 256", chunks.len()),
            ));
        }
        Ok(Self { tile, chunks })
    }

    /// Gives one chunk.
    ///
    /// # Arguments
    ///
    /// * `index` - `IndexY * 16 + IndexX`, `0..256`; a `u8` always fits.
    ///
    /// # Returns
    ///
    /// The chunk.
    pub(crate) fn chunk(&self, index: u8) -> &'a TerrainChunk {
        self.chunks[usize::from(index)]
    }
}

/// Builds the error of a terrain that does not hold the 256 chunks.
///
/// # Arguments
///
/// * `tile` - The ADT.
/// * `message` - What is wrong.
///
/// # Returns
///
/// A [`CollisionError::Adt`] holding a format error.
fn terrain_error(tile: AdtCoord, message: String) -> CollisionError {
    CollisionError::Adt {
        tile,
        source: WowReadError::Format(message),
    }
}

/// Gives the north-west corner of a chunk in F.
///
/// # Arguments
///
/// * `tile` - The ADT.
/// * `index_x` - Chunk column, `0..16`.
/// * `index_y` - Chunk row, `0..16`.
///
/// # Returns
///
/// `(x, y)` of the corner: the tile corner minus the chunk's offset south and east.
pub(crate) fn chunk_origin(tile: AdtCoord, index_x: u8, index_y: u8) -> (f64, f64) {
    let (corner_x, corner_y) = tile.corner();
    (
        corner_x - f64::from(index_y) * CHUNK_YD,
        corner_y - f64::from(index_x) * CHUNK_YD,
    )
}

/// Gives the horizontal box of a chunk in F.
///
/// # Arguments
///
/// * `tile` - The ADT.
/// * `index_x` - Chunk column, `0..16`.
/// * `index_y` - Chunk row, `0..16`.
///
/// # Returns
///
/// The box, `CHUNK_YD` on each side.
pub(crate) fn chunk_box(tile: AdtCoord, index_x: u8, index_y: u8) -> HorizontalBox {
    let (max_x, max_y) = chunk_origin(tile, index_x, index_y);
    HorizontalBox {
        min_x: max_x - CHUNK_YD,
        min_y: max_y - CHUNK_YD,
        max_x,
        max_y,
    }
}

/// Gives the position of one grid vertex in F.
///
/// # Arguments
///
/// * `origin` - The chunk's north-west corner from [`chunk_origin`].
/// * `chunk` - The chunk.
/// * `vertex` - Grid index, `0..145`.
///
/// # Returns
///
/// `[x, y, z]`: x is the origin minus the offset south, y the origin minus the offset east, z the chunk height.
fn vertex_position(origin: (f64, f64), chunk: &TerrainChunk, vertex: usize) -> [f64; 3] {
    let (south, east) = grid_offset(vertex);
    [
        origin.0 - south,
        origin.1 - east,
        f64::from(chunk.height(vertex)),
    ]
}

/// The terrain part of a tile gather.
#[derive(Debug, Default)]
pub(crate) struct TerrainOutput {
    /// Triangle corners.
    pub(crate) vertices: Vec<[f32; 3]>,
    /// Triangles as vertex indices.
    pub(crate) triangles: Vec<[u32; 3]>,
    /// One source per triangle.
    pub(crate) sources: Vec<TriangleSource>,
    /// Impassable chunks with a kept triangle.
    pub(crate) impassable_chunks: Vec<ImpassableChunk>,
    /// Chunks with holes that meet the request box.
    pub(crate) hole_chunks: Vec<HoleChunk>,
    /// Triangles emitted, impassable ones included.
    pub(crate) terrain_triangles: u32,
    /// Triangles of impassable chunks.
    pub(crate) impassable_triangles: u32,
    /// Hole cells of the listed hole chunks.
    pub(crate) hole_cells: u32,
}

/// The inputs of one terrain gather that do not change between tiles.
pub(crate) struct TerrainRequest {
    /// The tile that the request names, used in limit errors.
    pub(crate) request_tile: AdtCoord,
    /// The request box.
    pub(crate) request_box: HorizontalBox,
    /// Most triangles the output may hold.
    pub(crate) max_triangles: u32,
}

/// Gathers the terrain of one ADT into the output.
///
/// # Arguments
///
/// * `tile` - The ADT's indexed chunks.
/// * `request` - The request tile, box and triangle limit.
/// * `out` - Receives vertices, triangles, sources, bands, hole chunks and counters.
///
/// # Errors
///
/// Returns [`CollisionError::LimitExceeded`] naming the request tile when the output would hold more than
/// `max_triangles` triangles. The output is never truncated.
pub(crate) fn gather_terrain(
    tile: &TerrainTile<'_>,
    request: &TerrainRequest,
    out: &mut TerrainOutput,
) -> Result<(), CollisionError> {
    for index_y in 0..CHUNKS_PER_SIDE {
        for index_x in 0..CHUNKS_PER_SIDE {
            let chunk_id = index_y * CHUNKS_PER_SIDE + index_x;
            let chunk = tile.chunk(chunk_id);
            gather_chunk(tile.tile, chunk, chunk_id, request, out)?;
        }
    }
    Ok(())
}

/// Gathers one chunk.
///
/// # Arguments
///
/// * `tile` - The ADT that holds the chunk.
/// * `chunk` - The chunk.
/// * `chunk_id` - `IndexY * 16 + IndexX`.
/// * `request` - The request tile, box and triangle limit.
/// * `out` - The output to extend.
///
/// # Errors
///
/// Returns [`CollisionError::LimitExceeded`] when the triangle limit is passed.
fn gather_chunk(
    tile: AdtCoord,
    chunk: &TerrainChunk,
    chunk_id: u8,
    request: &TerrainRequest,
    out: &mut TerrainOutput,
) -> Result<(), CollisionError> {
    let index_x = chunk_id % CHUNKS_PER_SIDE;
    let index_y = chunk_id / CHUNKS_PER_SIDE;
    let bounds = chunk_box(tile, index_x, index_y);
    if !bounds.intersects(&request.request_box) {
        return Ok(());
    }
    let holes = chunk.hole_cells();
    if holes != 0 {
        out.hole_chunks.push(HoleChunk {
            tile,
            chunk: chunk_id,
            hole_cells: holes,
        });
        out.hole_cells += holes.count_ones();
    }
    let origin = chunk_origin(tile, index_x, index_y);
    let impassable = chunk.is_impassable();
    let mut slots = [NO_VERTEX; GRID_VERTICES];
    let mut kept = 0u32;
    for fan in chunk_triangles(holes) {
        let positions = fan
            .vertices
            .map(|vertex| vertex_position(origin, chunk, usize::from(vertex)));
        if !triangle_meets(&positions, &request.request_box) {
            continue;
        }
        let count = out.terrain_triangles + 1;
        if count > request.max_triangles {
            return Err(CollisionError::LimitExceeded {
                tile: request.request_tile,
                what: "triangles_per_tile",
                value: u64::from(count),
                limit: u64::from(request.max_triangles),
            });
        }
        let mut ids = [0u32; 3];
        for (id, (&vertex, position)) in ids.iter_mut().zip(fan.vertices.iter().zip(positions)) {
            let slot = &mut slots[usize::from(vertex)];
            if *slot == NO_VERTEX {
                *slot =
                    u32::try_from(out.vertices.len()).map_err(|_| too_many_vertices(request))?;
                out.vertices.push([
                    narrow_f32(position[0]),
                    narrow_f32(position[1]),
                    narrow_f32(position[2]),
                ]);
            }
            *id = *slot;
        }
        out.triangles.push(ids);
        out.sources.push(TriangleSource::Terrain {
            tile,
            chunk: chunk_id,
            cell: fan.cell,
            fan: fan.fan,
            impassable,
        });
        out.terrain_triangles = count;
        if impassable {
            out.impassable_triangles += 1;
        }
        kept += 1;
    }
    if impassable && kept > 0 {
        out.impassable_chunks
            .push(impassable_band(tile, chunk, chunk_id, bounds, holes));
    }
    Ok(())
}

/// Builds the error of a vertex count that does not fit `u32`.
///
/// # Arguments
///
/// * `request` - The request that names the tile.
///
/// # Returns
///
/// A [`CollisionError::LimitExceeded`] for `vertices_per_tile`.
fn too_many_vertices(request: &TerrainRequest) -> CollisionError {
    CollisionError::LimitExceeded {
        tile: request.request_tile,
        what: "vertices_per_tile",
        value: u64::from(u32::MAX) + 1,
        limit: u64::from(u32::MAX),
    }
}

/// Tells whether the horizontal AABB of a triangle meets the request box.
///
/// # Arguments
///
/// * `positions` - The three corners in F.
/// * `request_box` - The closed box.
///
/// # Returns
///
/// True when the boxes meet.
pub(crate) fn triangle_meets(positions: &[[f64; 3]; 3], request_box: &HorizontalBox) -> bool {
    let mut aabb = HorizontalBox {
        min_x: f64::INFINITY,
        min_y: f64::INFINITY,
        max_x: f64::NEG_INFINITY,
        max_y: f64::NEG_INFINITY,
    };
    for position in positions {
        aabb.min_x = aabb.min_x.min(position[0]);
        aabb.max_x = aabb.max_x.max(position[0]);
        aabb.min_y = aabb.min_y.min(position[1]);
        aabb.max_y = aabb.max_y.max(position[1]);
    }
    aabb.intersects(request_box)
}

/// Builds the band of an impassable chunk from every vertex of its non-hole fan triangles, not only the kept ones, so
/// every gather of a border chunk gets the same band.
///
/// # Arguments
///
/// * `tile` - The ADT that holds the chunk.
/// * `chunk` - The chunk.
/// * `chunk_id` - `IndexY * 16 + IndexX`.
/// * `bounds` - The chunk's horizontal box.
/// * `holes` - The chunk's hole mask.
///
/// # Returns
///
/// The band. The caller lists a chunk only when it kept a triangle, so the chunk has at least one non-hole fan
/// triangle.
fn impassable_band(
    tile: AdtCoord,
    chunk: &TerrainChunk,
    chunk_id: u8,
    bounds: HorizontalBox,
    holes: u64,
) -> ImpassableChunk {
    let mut min_z = f32::INFINITY;
    let mut max_z = f32::NEG_INFINITY;
    for fan in chunk_triangles(holes) {
        for vertex in fan.vertices {
            let height = chunk.height(usize::from(vertex));
            min_z = min_z.min(height);
            max_z = max_z.max(height);
        }
    }
    ImpassableChunk {
        tile,
        chunk: chunk_id,
        bounds,
        min_z,
        max_z,
    }
}
