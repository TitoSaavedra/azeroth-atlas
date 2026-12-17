//! The `--debug-dump` diagnostic writers: pure Wavefront OBJ formatters for per-sub-tile bake inputs, area paint
//! prisms and baked navmesh detail triangles, plus the atomic file writer called by the bake job.

use std::collections::HashMap;
use std::fmt::Write;
use std::path::Path;

use bakers::collision::{TileCollision, TriangleSource};
use bakers::navsource::{InputSource, InputTriangle, NavInputItems, NavSource};
use navmesh::{
    AREAS, AdtProbe, BakeBox, NavSettings, SubtileKey, SurfaceArea, SurfaceTriangle, WorldPoint,
};
use wowread::world_frame::AdtCoord;

use super::plan::{border_yd, key_of};
use crate::error::CliError;
use crate::fs_io::write_atomic;

/// Returns the canonical name of a [`SurfaceArea`] from [`AREAS`].
///
/// # Arguments
///
/// * `area` - The surface area.
///
/// # Returns
///
/// The variant name (e.g. `"Ground"`, `"ShallowWater"`), or `"unknown"` when absent.
fn area_name(area: SurfaceArea) -> &'static str {
    AREAS
        .iter()
        .find(|row| row.area == area)
        .map_or("unknown", |row| row.name)
}

/// Resolves the OBJ group name of one input triangle from its source record.
///
/// Terrain maps to `terrain`; WMO faces and WMO doodads map to `wmo_{parent uid}_g{group}`; M2 placements map to
/// `m2_{uid}`; liquid surfaces map to `liquid_{area}`.
///
/// # Arguments
///
/// * `triangle` - The input triangle pushed by [`NavSource`].
/// * `tc` - The collision gather that owns the C1 sources and placement rows.
///
/// # Returns
///
/// The group name for the `g` line.
fn input_group_name(triangle: &InputTriangle, tc: &TileCollision) -> String {
    match triangle.source {
        InputSource::Collision(c1_id) => {
            let source = usize::try_from(c1_id)
                .ok()
                .and_then(|slot| tc.sources.get(slot));
            match source {
                Some(TriangleSource::Terrain { .. }) => "terrain".to_owned(),
                Some(
                    TriangleSource::Wmo {
                        placement, group, ..
                    }
                    | TriangleSource::WmoDoodad {
                        placement, group, ..
                    },
                ) => {
                    let uid = usize::try_from(*placement)
                        .ok()
                        .and_then(|slot| tc.placements.get(slot))
                        .map_or(0, |row| row.unique_id);
                    format!("wmo_{uid}_g{group}")
                }
                Some(TriangleSource::M2 { placement, .. }) => {
                    let uid = usize::try_from(*placement)
                        .ok()
                        .and_then(|slot| tc.placements.get(slot))
                        .map_or(0, |row| row.unique_id);
                    format!("m2_{uid}")
                }
                None => "unknown".to_owned(),
            }
        }
        InputSource::Liquid(_) => {
            let name = triangle.forced.map_or("unknown", area_name);
            format!("liquid_{name}")
        }
    }
}

/// Writes grouped triangles as Wavefront OBJ text in frame F with one `o` line, `g` groups in first-use order,
/// `{:.4}` vertices and 1-based `u32`-range face indices.
///
/// # Arguments
///
/// * `header` - Leading comment line without `# ` prefix or newline.
/// * `object` - Object name for the single `o` line.
/// * `groups` - `(group_name, triangles)` pairs in first-use order.
///
/// # Returns
///
/// The complete OBJ text.
fn write_triangle_groups(
    header: &str,
    object: &str,
    groups: &[(String, Vec<[WorldPoint; 3]>)],
) -> String {
    let mut text = String::new();
    let _ = writeln!(text, "# {header}");
    let _ = writeln!(text, "o {object}");
    let mut next_vertex: u32 = 1;
    for (group_name, triangles) in groups {
        if triangles.is_empty() {
            continue;
        }
        let _ = writeln!(text, "g {group_name}");
        let mut group_faces: Vec<[u32; 3]> = Vec::with_capacity(triangles.len());
        for corners in triangles {
            let Some(i1) = next_vertex.checked_add(1) else {
                break;
            };
            let Some(i2) = i1.checked_add(1) else {
                break;
            };
            let Some(after) = i2.checked_add(1) else {
                break;
            };
            let i0 = next_vertex;
            for corner in corners {
                let _ = writeln!(text, "v {:.4} {:.4} {:.4}", corner.x, corner.y, corner.z);
            }
            group_faces.push([i0, i1, i2]);
            next_vertex = after;
        }
        for [a, b, c] in group_faces {
            let _ = writeln!(text, "f {a} {b} {c}");
        }
    }
    text
}

/// Formats the input triangles of one sub-tile box as Wavefront OBJ text in frame F.
///
/// Emits one `o input` line and one `g` group per source in first-use order (`terrain`, `wmo_{uid}_g{group}`,
/// `m2_{uid}`, `liquid_{area}`). An empty input produces header-only text (`# ...` and `o input`).
///
/// # Arguments
///
/// * `items` - The triangles and paints that [`NavSource`] pushes for the sub-tile box.
/// * `tc` - The collision gather that resolves C1 triangle sources and placement unique ids.
///
/// # Returns
///
/// The Wavefront OBJ text.
pub(crate) fn input_obj(items: &NavInputItems, tc: &TileCollision) -> String {
    let mut groups: Vec<(String, Vec<[WorldPoint; 3]>)> = Vec::new();
    let mut index_by_name: HashMap<String, usize> = HashMap::new();
    for triangle in &items.triangles {
        let name = input_group_name(triangle, tc);
        if let Some(&slot) = index_by_name.get(&name) {
            groups[slot].1.push(triangle.v);
        } else {
            let slot = groups.len();
            index_by_name.insert(name.clone(), slot);
            groups.push((name, vec![triangle.v]));
        }
    }
    write_triangle_groups("navmesh input triangles (frame F)", "input", &groups)
}

/// Formats the area paint volumes of one sub-tile box as Wavefront OBJ text in frame F.
///
/// Each paint outline with at least three vertices is extruded between `z_min` and `z_max` as a closed prism with
/// `2 * n` vertices (`n` bottom ring, `n` top ring) and closed triangular faces (bottom cap, top cap and side quads)
/// under `g paint_{area}_{id}`. An empty input produces header-only text (`# ...` and `o paints`).
///
/// # Arguments
///
/// * `items` - The triangles and paints that [`NavSource`] pushes for the sub-tile box.
///
/// # Returns
///
/// The Wavefront OBJ text.
pub(crate) fn paints_obj(items: &NavInputItems) -> String {
    let mut text = String::new();
    let _ = writeln!(text, "# navmesh area paints (frame F)");
    let _ = writeln!(text, "o paints");
    let mut next_vertex: u32 = 1;
    for paint in &items.paints {
        let n = paint.outline.len();
        if n < 3 {
            continue;
        }
        let Ok(n_u32) = u32::try_from(n) else {
            continue;
        };
        let Some(ring_count) = n_u32.checked_mul(2) else {
            break;
        };
        let Some(after) = next_vertex.checked_add(ring_count) else {
            break;
        };
        let base = next_vertex;
        let top_base = base + n_u32;
        let _ = writeln!(text, "g paint_{}_{}", area_name(paint.area), paint.id);
        for &(x, y) in &paint.outline {
            let _ = writeln!(text, "v {x:.4} {y:.4} {:.4}", paint.z_min);
        }
        for &(x, y) in &paint.outline {
            let _ = writeln!(text, "v {x:.4} {y:.4} {:.4}", paint.z_max);
        }
        // Bottom cap fan (outward normal downward).
        for step in 1..(n_u32 - 1) {
            let _ = writeln!(text, "f {} {} {}", base, base + step + 1, base + step);
        }
        // Top cap fan (outward normal upward).
        for step in 1..(n_u32 - 1) {
            let _ = writeln!(
                text,
                "f {} {} {}",
                top_base,
                top_base + step,
                top_base + step + 1
            );
        }
        // Closed side walls (two triangles per edge).
        for step in 0..n_u32 {
            let next = (step + 1) % n_u32;
            let b0 = base + step;
            let b1 = base + next;
            let t0 = top_base + step;
            let t1 = top_base + next;
            let _ = writeln!(text, "f {b0} {b1} {t1}");
            let _ = writeln!(text, "f {b0} {t1} {t0}");
        }
        next_vertex = after;
    }
    text
}

/// Formats the baked navmesh detail triangles of one sub-tile as Wavefront OBJ text in frame F.
///
/// Emits one `o navmesh` line and one `g area_{name}` group per surface area in first-use order. An empty input
/// produces header-only text (`# ...` and `o navmesh`).
///
/// # Arguments
///
/// * `triangles` - The detail triangles belonging to the sub-tile.
///
/// # Returns
///
/// The Wavefront OBJ text.
pub(crate) fn navmesh_obj(triangles: &[SurfaceTriangle]) -> String {
    let mut groups: Vec<(String, Vec<[WorldPoint; 3]>)> = Vec::new();
    let mut index_by_name: HashMap<String, usize> = HashMap::new();
    for triangle in triangles {
        let name = format!("area_{}", area_name(triangle.area));
        if let Some(&slot) = index_by_name.get(&name) {
            groups[slot].1.push(triangle.v);
        } else {
            let slot = groups.len();
            index_by_name.insert(name.clone(), slot);
            groups.push((name, vec![triangle.v]));
        }
    }
    write_triangle_groups("navmesh detail triangles (frame F)", "navmesh", &groups)
}

/// Whether the horizontal centroid of a detail triangle lies inside a closed box.
///
/// # Arguments
///
/// * `triangle` - The detail triangle.
/// * `bounds` - The sub-tile core box.
///
/// # Returns
///
/// True when the centroid `(x, y)` lies in `[min_x, max_x] x [min_y, max_y]`.
fn centroid_in_box(triangle: &SurfaceTriangle, bounds: &BakeBox) -> bool {
    let x = f64::from(triangle.v[0].x + triangle.v[1].x + triangle.v[2].x) / 3.0;
    let y = f64::from(triangle.v[0].y + triangle.v[1].y + triangle.v[2].y) / 3.0;
    x >= bounds.min_x && x <= bounds.max_x && y >= bounds.min_y && y <= bounds.max_y
}

/// Writes the per-sub-tile `.input.obj`, `.paints.obj` and `.navmesh.obj` files for one baked ADT into `dump_dir`
/// through [`write_atomic`].
///
/// # Arguments
///
/// * `dump_dir` - Target directory; created automatically when missing.
/// * `coord` - ADT coordinate.
/// * `tc` - The gathered collision of the ADT.
/// * `src` - The [`NavSource`] used to bake the ADT.
/// * `probe` - The [`AdtProbe`] of the baked ADT, or `None` when the ADT baked empty.
/// * `nav` - The bake settings (provides `subtiles_per_adt` and the border width).
///
/// # Returns
///
/// The number of OBJ files written (`3 * k * k`).
///
/// # Errors
///
/// Returns [`CliError::Navmesh`] when a sub-tile box or input query fails, and [`CliError::Io`] when creating the
/// directory or writing any OBJ file fails.
pub(crate) fn write_adt_dump(
    dump_dir: &Path,
    coord: AdtCoord,
    tc: &TileCollision,
    src: &NavSource<'_>,
    probe: Option<&AdtProbe>,
    nav: &NavSettings,
) -> Result<u32, CliError> {
    let k = nav.subtiles_per_adt;
    let adt_key = key_of(coord);
    let border = border_yd(nav);
    let all_detail: Vec<SurfaceTriangle> =
        probe.map(AdtProbe::detail_triangles).unwrap_or_default();
    let mut files: u32 = 0;

    for sr in 0..k {
        for sc in 0..k {
            let sub_key = SubtileKey {
                adt: adt_key,
                sc,
                sr,
            };
            let core = sub_key
                .bounds(k)
                .map_err(|error| CliError::Navmesh(format!("sub-tile bounds failed: {error}")))?;
            let bordered = BakeBox {
                min_x: core.min_x - border,
                min_y: core.min_y - border,
                max_x: core.max_x + border,
                max_y: core.max_y + border,
            };
            let items = src.input_items(&bordered).map_err(|error| {
                CliError::Navmesh(format!("sub-tile input items failed: {error}"))
            })?;
            let sub_detail: Vec<SurfaceTriangle> = all_detail
                .iter()
                .copied()
                .filter(|triangle| centroid_in_box(triangle, &core))
                .collect();

            let stem = format!("{:02}_{:02}_{sc}_{sr}", coord.x, coord.y);
            write_atomic(
                &dump_dir.join(format!("{stem}.input.obj")),
                input_obj(&items, tc).as_bytes(),
            )?;
            write_atomic(
                &dump_dir.join(format!("{stem}.paints.obj")),
                paints_obj(&items).as_bytes(),
            )?;
            write_atomic(
                &dump_dir.join(format!("{stem}.navmesh.obj")),
                navmesh_obj(&sub_detail).as_bytes(),
            )?;
            files += 3;
        }
    }

    Ok(files)
}
