//! Wavefront OBJ text of the collision triangles of one placement, for `collision-check --export-obj`.

use std::fmt::Write;

use bakers::collision::{TileCollision, TriangleOrigin, TriangleSource};

/// The origins an export can hold, in output order, with the name of their `o` line.
const EXPORT_ORIGINS: [(TriangleOrigin, &str); 3] = [
    (TriangleOrigin::Wmo, "wmo"),
    (TriangleOrigin::WmoDoodad, "wmo_doodad"),
    (TriangleOrigin::M2, "m2"),
];

/// Gives the index into `TileCollision::placements` that a triangle source cites.
///
/// # Arguments
///
/// * `source` - The triangle's source record.
///
/// # Returns
///
/// The placement index, or `None` for terrain.
fn placement_of(source: &TriangleSource) -> Option<usize> {
    let index = match source {
        TriangleSource::Wmo { placement, .. }
        | TriangleSource::WmoDoodad { placement, .. }
        | TriangleSource::M2 { placement, .. } => *placement,
        TriangleSource::Terrain { .. } => return None,
    };
    usize::try_from(index).ok()
}

/// Writes the triangles whose source cites one placement as OBJ text in frame F.
///
/// Each origin (WMO group face, WMO doodad, M2) gets one `o` line, then its `v` lines (three per triangle, not shared)
/// and its `f` lines with 1-based indices that run on across origins. Tiles are read in the order given.
///
/// # Arguments
///
/// * `collision` - The gathered tiles that list the placement.
/// * `unique_id` - The `unique_id` of the placement to keep.
///
/// # Returns
///
/// The OBJ text; empty of faces when no triangle cites the placement.
#[must_use]
pub fn obj_text(collision: &[TileCollision], unique_id: u32) -> String {
    let mut text = String::new();
    let mut written_vertices = 0usize;
    for (origin, name) in EXPORT_ORIGINS {
        let mut vertices: Vec<[f32; 3]> = Vec::new();
        for tile in collision {
            for (triangle, source) in tile.triangles.iter().zip(&tile.sources) {
                let cites_id = placement_of(source)
                    .and_then(|index| tile.placements.get(index))
                    .is_some_and(|row| row.unique_id == unique_id);
                if source.origin() != origin || !cites_id {
                    continue;
                }
                for corner in triangle {
                    let position = usize::try_from(*corner)
                        .ok()
                        .and_then(|slot| tile.vertices.get(slot));
                    if let Some(position) = position {
                        vertices.push(*position);
                    }
                }
            }
        }
        if vertices.is_empty() {
            continue;
        }
        let _ = writeln!(text, "o {name}");
        for vertex in &vertices {
            let _ = writeln!(text, "v {:.4} {:.4} {:.4}", vertex[0], vertex[1], vertex[2]);
        }
        for face in 0..vertices.len() / 3 {
            let first = written_vertices + face * 3 + 1;
            let _ = writeln!(text, "f {} {} {}", first, first + 1, first + 2);
        }
        written_vertices += vertices.len();
    }
    text
}

#[cfg(test)]
mod tests {
    use bakers::collision::{
        PlacementKind, PlacementRow, TileCollision, TileCollisionStats, TriangleSource,
    };
    use wowread::world_frame::{AdtCoord, HorizontalBox};

    use super::obj_text;

    fn row(unique_id: u32, kind: PlacementKind) -> PlacementRow {
        PlacementRow {
            kind,
            unique_id,
            file_id: 1,
            position: [0.0; 3],
            rotation_deg: [0.0; 3],
            scale: 1.0,
            raw_scale: 1024,
            flags: 0,
            doodad_set: 0,
            stored_bounds: None,
            stored_extent_yd: None,
            collision_bounds: ([0.0; 3], [0.0; 3]),
        }
    }

    /// One tile with a WMO face of placement 0 (unique id 7), an M2 triangle of placement 1 (unique id 9) and a
    /// terrain triangle.
    fn tile() -> TileCollision {
        let bounds = HorizontalBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 1.0,
            max_y: 1.0,
        };
        TileCollision {
            map_id: 0,
            tile: AdtCoord { x: 1, y: 1 },
            core: bounds,
            bounds,
            vertices: vec![
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [0.0, 1.0, 0.5],
                [2.0, 2.0, 2.0],
            ],
            triangles: vec![[0, 1, 2], [1, 2, 3], [0, 1, 3]],
            sources: vec![
                TriangleSource::Wmo {
                    placement: 0,
                    group: 0,
                    group_flags: 0,
                    face: 0,
                },
                TriangleSource::M2 {
                    placement: 1,
                    triangle: 0,
                },
                TriangleSource::Terrain {
                    tile: AdtCoord { x: 1, y: 1 },
                    chunk: 0,
                    cell: 0,
                    fan: 0,
                    impassable: false,
                },
            ],
            placements: vec![row(7, PlacementKind::Wmo), row(9, PlacementKind::M2)],
            liquids: Vec::new(),
            impassable_chunks: Vec::new(),
            hole_chunks: Vec::new(),
            input_files: Vec::new(),
            stats: TileCollisionStats::default(),
        }
    }

    #[test]
    fn exports_only_the_triangles_of_the_unique_id() {
        let text = obj_text(&[tile()], 7);
        let expected = "o wmo\n\
                        v 0.0000 0.0000 0.0000\n\
                        v 1.0000 0.0000 0.0000\n\
                        v 0.0000 1.0000 0.5000\n\
                        f 1 2 3\n";
        assert_eq!(text, expected);
    }

    #[test]
    fn indices_run_on_across_tiles_and_origins() {
        let text = obj_text(&[tile(), tile()], 9);
        let faces: Vec<&str> = text.lines().filter(|line| line.starts_with("f ")).collect();
        assert_eq!(faces, ["f 1 2 3", "f 4 5 6"]);
        assert_eq!(text.matches("o m2").count(), 1);
    }

    #[test]
    fn indices_run_on_across_origins_of_one_unique_id() {
        let mut shared = tile();
        shared.placements[1] = row(7, PlacementKind::M2);
        let text = obj_text(&[shared], 7);
        let origins: Vec<&str> = text.lines().filter(|line| line.starts_with("o ")).collect();
        let faces: Vec<&str> = text.lines().filter(|line| line.starts_with("f ")).collect();
        assert_eq!(origins, ["o wmo", "o m2"]);
        assert_eq!(faces, ["f 1 2 3", "f 4 5 6"]);
    }

    #[test]
    fn an_unknown_unique_id_gives_no_faces() {
        assert_eq!(obj_text(&[tile()], 1234), "");
    }
}
