//! Synthetic navmesh world builder for router integration tests (part 04 section 9.2).
//!
//! Builds coarse, in-memory `WNAV` worlds using `navmesh::bake_adt`, `navmesh::encode_wnav` and
//! `navmesh::label_islands` with zero binary fixtures and zero game data.

use std::collections::BTreeMap;

use navmesh::{
    AdtBakeOutcome, AdtBytes, AdtKey, BakeBox, BakeLimits, BakedAdtSpec, CollisionSource,
    Generation, NavError, NavSettings, OffMeshLink, PaintOut, SurfaceArea, TILE_YD, TriangleOut,
    WorldPoint, WorldSpec, bake_adt, encode_wnav, label_islands, sha256,
};
use router::tilecache::{AdtFile, MapGeneration};

use super::MemLoader;

/// Maximum ADTs allowed in a synthetic test world.
const MAX_SYNTHETIC_ADTS: usize = 16;

/// Coarse navmesh settings of part 04 section 9.2 (`indoor_bits: false` named explicitly).
#[must_use]
pub fn coarse_settings() -> NavSettings {
    let base = NavSettings::product(4).expect("product(4) settings must succeed");
    NavSettings {
        cells_per_adt: 400,
        subtiles_per_adt: 4,
        cell_height_yd: 0.4,
        climb_cells: 9,
        agent_radius_cells: 1,
        agent_height_cells: 5,
        indoor_bits: false,
        ..base
    }
}

/// Narrow `f64` to `f32` for synthetic test geometry coordinates.
#[allow(
    clippy::cast_possible_truncation,
    reason = "synthetic test coordinates are small finite values"
)]
fn f32_coord(value: f64) -> f32 {
    value as f32
}

/// In-memory [`CollisionSource`] built from flat quads and obstacle boxes.
#[derive(Clone, Debug, Default)]
pub struct SyntheticScene {
    triangles: Vec<([WorldPoint; 3], Option<SurfaceArea>)>,
}

impl SyntheticScene {
    /// Creates an empty scene.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a single triangle with an optional forced surface area.
    pub fn triangle(&mut self, corners: [WorldPoint; 3], forced: Option<SurfaceArea>) {
        self.triangles.push((corners, forced));
    }

    /// Adds a quad (CCW seen from `+z`) as two triangles.
    pub fn quad(&mut self, corners: [WorldPoint; 4], forced: Option<SurfaceArea>) {
        self.triangle([corners[0], corners[1], corners[2]], forced);
        self.triangle([corners[0], corners[2], corners[3]], forced);
    }

    /// Adds a horizontal walkable floor over `[x0, x1] x [y0, y1]` at height `z`.
    pub fn floor(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, z: f32) {
        self.quad(
            [
                WorldPoint { x: x0, y: y0, z },
                WorldPoint { x: x1, y: y0, z },
                WorldPoint { x: x1, y: y1, z },
                WorldPoint { x: x0, y: y1, z },
            ],
            None,
        );
    }

    /// Adds an axis-aligned vertical obstacle box over `[x0, x1] x [y0, y1]` from `z0` to `z1`.
    pub fn obstacle_box(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, z0: f32, z1: f32) {
        // Four vertical walls (too steep to walk, carving a hole in the navmesh).
        self.quad(
            [
                WorldPoint {
                    x: x0,
                    y: y0,
                    z: z0,
                },
                WorldPoint {
                    x: x1,
                    y: y0,
                    z: z0,
                },
                WorldPoint {
                    x: x1,
                    y: y0,
                    z: z1,
                },
                WorldPoint {
                    x: x0,
                    y: y0,
                    z: z1,
                },
            ],
            None,
        );
        self.quad(
            [
                WorldPoint {
                    x: x1,
                    y: y0,
                    z: z0,
                },
                WorldPoint {
                    x: x1,
                    y: y1,
                    z: z0,
                },
                WorldPoint {
                    x: x1,
                    y: y1,
                    z: z1,
                },
                WorldPoint {
                    x: x1,
                    y: y0,
                    z: z1,
                },
            ],
            None,
        );
        self.quad(
            [
                WorldPoint {
                    x: x1,
                    y: y1,
                    z: z0,
                },
                WorldPoint {
                    x: x0,
                    y: y1,
                    z: z0,
                },
                WorldPoint {
                    x: x0,
                    y: y1,
                    z: z1,
                },
                WorldPoint {
                    x: x1,
                    y: y1,
                    z: z1,
                },
            ],
            None,
        );
        self.quad(
            [
                WorldPoint {
                    x: x0,
                    y: y1,
                    z: z0,
                },
                WorldPoint {
                    x: x0,
                    y: y0,
                    z: z0,
                },
                WorldPoint {
                    x: x0,
                    y: y0,
                    z: z1,
                },
                WorldPoint {
                    x: x0,
                    y: y1,
                    z: z1,
                },
            ],
            None,
        );
    }
}

impl CollisionSource for SyntheticScene {
    fn triangles(&self, _bounds: &BakeBox, out: &mut TriangleOut) -> Result<(), NavError> {
        for (idx, &(corners, forced)) in self.triangles.iter().enumerate() {
            let id = u64::try_from(idx).unwrap_or(u64::MAX);
            out.push(id, corners, forced)?;
        }
        Ok(())
    }

    fn paints(&self, _bounds: &BakeBox, _out: &mut PaintOut) -> Result<(), NavError> {
        Ok(())
    }

    fn links(&self, _core: &BakeBox, _out: &mut Vec<OffMeshLink>) -> Result<(), NavError> {
        Ok(())
    }

    fn z_range(&self, bounds: &BakeBox) -> Result<Option<(f32, f32)>, NavError> {
        let mut lo = f32::INFINITY;
        let mut hi = f32::NEG_INFINITY;
        for &(corners, _) in &self.triangles {
            let min_x = corners
                .iter()
                .map(|p| f64::from(p.x))
                .fold(f64::INFINITY, f64::min);
            let max_x = corners
                .iter()
                .map(|p| f64::from(p.x))
                .fold(f64::NEG_INFINITY, f64::max);
            let min_y = corners
                .iter()
                .map(|p| f64::from(p.y))
                .fold(f64::INFINITY, f64::min);
            let max_y = corners
                .iter()
                .map(|p| f64::from(p.y))
                .fold(f64::NEG_INFINITY, f64::max);
            let touches = max_x >= bounds.min_x
                && min_x <= bounds.max_x
                && max_y >= bounds.min_y
                && min_y <= bounds.max_y;
            if touches {
                for pt in corners {
                    lo = lo.min(pt.z);
                    hi = hi.max(pt.z);
                }
            }
        }
        if lo.is_finite() && hi.is_finite() {
            Ok(Some((lo, hi)))
        } else {
            Ok(None)
        }
    }
}

/// In-memory [`AdtBytes`] reader used by [`label_islands`].
struct MemAdtBytes<'a> {
    bytes: &'a BTreeMap<AdtKey, Vec<u8>>,
}

impl AdtBytes for MemAdtBytes<'_> {
    fn read(&self, adt: AdtKey) -> Result<Vec<u8>, NavError> {
        self.bytes.get(&adt).cloned().ok_or(NavError::NotKnown(adt))
    }
}

/// A baked synthetic world ready to stage into [`router::tilecache::TileCache`].
#[derive(Clone, Debug)]
pub struct BuiltWorld {
    /// Map id.
    pub map_id: u32,
    /// Generation id.
    pub generation: Generation,
    /// World spec with baked ADTs and labelled islands.
    pub spec: WorldSpec,
    /// Index file entries for every baked ADT.
    pub files: Vec<AdtFile>,
    /// Raw encoded `WNAV` bytes per ADT.
    pub wnav_bytes: BTreeMap<AdtKey, Vec<u8>>,
}

impl BuiltWorld {
    /// Builds a fresh [`MapGeneration`] for staging into a [`router::tilecache::TileCache`].
    #[must_use]
    pub fn to_generation(&self) -> MapGeneration {
        MapGeneration {
            spec: self.spec.clone(),
            files: self.files.clone(),
            unbaked: Vec::new(),
            links: Vec::new(),
        }
    }

    /// Builds a [`MemLoader`] populated with all baked `WNAV` files of this world.
    #[must_use]
    pub fn loader(&self) -> MemLoader {
        MemLoader::from_map(&self.wnav_bytes)
    }

    /// Returns the sum of file bytes across all baked ADTs of this world.
    #[must_use]
    pub fn total_file_bytes(&self) -> u64 {
        self.files
            .iter()
            .map(|f| f.bytes)
            .fold(0_u64, u64::saturating_add)
    }
}

/// Bakes `adts` from `scene` with [`coarse_settings`], encodes `WNAV` files, labels islands and
/// returns a [`BuiltWorld`].
#[must_use]
pub fn build_world(
    map_id: u32,
    generation: Generation,
    adts: &[AdtKey],
    scene: &SyntheticScene,
) -> BuiltWorld {
    assert!(
        adts.len() <= MAX_SYNTHETIC_ADTS,
        "synthetic world must have at most {MAX_SYNTHETIC_ADTS} ADTs"
    );
    let settings = coarse_settings();
    let limits = BakeLimits::default();
    let mut wnav_bytes = BTreeMap::new();
    let mut baked_specs = Vec::new();
    let mut files = Vec::new();
    let mut adt_hashes = Vec::new();
    let mut z_min = f32::INFINITY;
    let mut z_max = f32::NEG_INFINITY;

    for &adt in adts {
        let outcome =
            bake_adt(scene, None, map_id, adt, &settings, &limits).expect("synthetic bake_adt");
        let AdtBakeOutcome::Baked(bake) = outcome else {
            continue;
        };
        for sub in &bake.subtiles {
            z_min = z_min.min(sub.z_min);
            z_max = z_max.max(sub.z_max);
        }
        let subtiles: Vec<(u8, u8)> = bake.subtiles.iter().map(|s| (s.sc, s.sr)).collect();
        let bytes = encode_wnav(&bake, &settings, [0_u8; 16]).expect("synthetic encode_wnav");
        let digest = sha256(&bytes);
        let file_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        files.push(AdtFile {
            adt,
            file: format!("{}_{}.wnav", adt.ax, adt.ay),
            bytes: file_len,
        });
        baked_specs.push(BakedAdtSpec {
            adt,
            sha256: digest,
            subtiles,
        });
        adt_hashes.push((adt, digest));
        wnav_bytes.insert(adt, bytes);
    }

    let reader = MemAdtBytes { bytes: &wnav_bytes };
    let islands =
        label_islands(map_id, &settings, &adt_hashes, &reader).expect("synthetic label_islands");

    if !z_min.is_finite() {
        z_min = -10.0;
        z_max = 10.0;
    }

    let spec = WorldSpec {
        map_id,
        settings,
        generation,
        z_min,
        z_max,
        baked: baked_specs,
        islands,
    };

    BuiltWorld {
        map_id,
        generation,
        spec,
        files,
        wnav_bytes,
    }
}

/// Builds a flat floor over the 2 x 2 ADT grid `(32, 32), (33, 32), (32, 33), (33, 33)` at `z = 0`.
#[must_use]
pub fn flat_floor_2x2(map_id: u32, generation: Generation) -> BuiltWorld {
    let adts = [
        AdtKey { ax: 32, ay: 32 },
        AdtKey { ax: 33, ay: 32 },
        AdtKey { ax: 32, ay: 33 },
        AdtKey { ax: 33, ay: 33 },
    ];
    let extent = f32_coord(2.0 * TILE_YD);
    let mut scene = SyntheticScene::new();
    scene.floor(-extent - 10.0, -extent - 10.0, 10.0, 10.0, 0.0);
    build_world(map_id, generation, &adts, &scene)
}

/// Builds a 3-ADT horizontal corridor `(32, 32), (33, 32), (34, 32)` with staggered small pillars
/// so a long path across it visits ~80-150 polygons (used to trigger small->large escalation and
/// chained fallback with small injected pools).
#[must_use]
pub fn pillar_corridor_3x1(map_id: u32, generation: Generation) -> BuiltWorld {
    let adts = [
        AdtKey { ax: 32, ay: 32 },
        AdtKey { ax: 33, ay: 32 },
        AdtKey { ax: 34, ay: 32 },
    ];
    let y_min = -f32_coord(3.0 * TILE_YD) - 10.0;
    let x_min = -f32_coord(TILE_YD) - 10.0;
    let mut scene = SyntheticScene::new();
    scene.floor(x_min, y_min, 10.0, 10.0, 0.0);

    // Place rows of small 4x4 yd pillars along the y axis (from y = -60 down to y = -1500) so the
    // navmesh tessellates into many polygons along the corridor while remaining easily walkable.
    let mut y = -60.0_f32;
    let mut row = 0_u32;
    while y > -1520.0 {
        let x_offset = if row % 2 == 0 { 0.0 } else { 15.0 };
        for col in 0..4 {
            #[allow(
                clippy::cast_precision_loss,
                reason = "small column index fits cleanly in f32"
            )]
            let cx = -180.0 - (col as f32) * 30.0 - x_offset;
            scene.obstacle_box(cx - 2.0, y - 2.0, cx + 2.0, y + 2.0, -1.0, 6.0);
        }
        y -= 30.0;
        row += 1;
    }

    build_world(map_id, generation, &adts, &scene)
}

/// Builds a single-ADT world `(32, 32)` with two walkable floors 6 yd apart (`z = 0` and `z = 6`)
/// under the same horizontal footprint.
#[must_use]
pub fn two_floors_world(map_id: u32, generation: Generation) -> BuiltWorld {
    let adts = [AdtKey { ax: 32, ay: 32 }];
    let mut scene = SyntheticScene::new();
    // Large enough (> 120 yd wide) that both floors easily escape the 60 yd escape radius.
    scene.floor(-450.0, -450.0, -50.0, -50.0, 0.0);
    scene.floor(-450.0, -450.0, -50.0, -50.0, 6.0);
    build_world(map_id, generation, &adts, &scene)
}

/// Builds a single-ADT world `(32, 32)` with two disconnected walkable islands separated by a gap.
#[must_use]
pub fn two_islands_world(map_id: u32, generation: Generation) -> BuiltWorld {
    let adts = [AdtKey { ax: 32, ay: 32 }];
    let mut scene = SyntheticScene::new();
    // Island A: x in [-200, -50], y in [-400, -100]
    scene.floor(-200.0, -400.0, -50.0, -100.0, 0.0);
    // Island B: x in [-450, -300], y in [-400, -100] (100 yd gap between -200 and -300)
    scene.floor(-450.0, -400.0, -300.0, -100.0, 0.0);
    build_world(map_id, generation, &adts, &scene)
}
