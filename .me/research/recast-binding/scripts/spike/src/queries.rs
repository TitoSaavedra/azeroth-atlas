//! Named queries: running them against a `NavWorld` and describing the result.

use crate::adapter::{
    NavQuery, NavWorld, PathResult, PathStatus, SnapOutcome, SpikeFilter, TileCoord, WorldPoint,
};
use crate::json::{Value, num, num_or_null, num_usize, obj, text};
use crate::scene::{QueryDef, Scene};

/// Search nodes used by every query (the Detour maximum).
pub const MAX_NODES: usize = 65_535;

/// What a named query produced.
#[derive(Clone, Debug)]
pub struct Outcome {
    /// `Complete`, `Incomplete` or `NeedTiles`.
    pub status: String,
    /// Why no path was searched, when a snap failed.
    pub snap_failure: Option<String>,
    /// Tiles the query asks for.
    pub tiles_needed: Vec<TileCoord>,
    /// The path, when one was searched.
    pub path: Option<PathResult>,
}

impl Outcome {
    /// Corridor polygon count.
    #[must_use]
    pub fn poly_count(&self) -> usize {
        self.path.as_ref().map_or(0, |path| path.polys.len())
    }

    /// Corner count.
    #[must_use]
    pub fn corner_count(&self) -> usize {
        self.path.as_ref().map_or(0, |path| path.corners.len())
    }

    /// Straight-path length.
    #[must_use]
    pub fn length(&self) -> f32 {
        self.path.as_ref().map_or(0.0, |path| path.length)
    }

    /// Corridor cost.
    #[must_use]
    pub fn cost(&self) -> f32 {
        self.path.as_ref().map_or(0.0, |path| path.cost)
    }

    /// First link used.
    #[must_use]
    pub fn uses_link(&self) -> Option<u32> {
        self.path.as_ref().and_then(|path| path.uses_link)
    }

    /// Areas of the corridor.
    #[must_use]
    pub fn areas(&self) -> Vec<u8> {
        self.path
            .as_ref()
            .map_or_else(Vec::new, |path| path.areas_visited.clone())
    }
}

/// Runs one query: snap both ends with `snap_filter`, then search with
/// `path_filter` (the two differ only in a supplemental variant).
///
/// # Errors
/// Returns a message for an adapter error.
pub fn run_with(
    query: &mut NavQuery<'_>,
    def: &QueryDef,
    snap_filter: &SpikeFilter,
    path_filter: &SpikeFilter,
) -> Result<Outcome, String> {
    let start = query
        .snap(
            WorldPoint::from_array(def.start),
            def.half_horizontal,
            def.half_vertical,
            snap_filter,
        )
        .map_err(|e| e.to_string())?;
    let end = query
        .snap(
            WorldPoint::from_array(def.end),
            def.half_horizontal,
            def.half_vertical,
            snap_filter,
        )
        .map_err(|e| e.to_string())?;
    let mut needed = Vec::new();
    let mut failure = None;
    for (label, outcome) in [("start", &start), ("end", &end)] {
        match outcome {
            SnapOutcome::NeedTile(coord) => needed.push(*coord),
            SnapOutcome::NotFound => failure = Some(format!("{label} snap found no polygon")),
            SnapOutcome::Found(_) => {}
        }
    }
    if !needed.is_empty() {
        needed.sort();
        needed.dedup();
        return Ok(Outcome {
            status: "NeedTiles".to_string(),
            snap_failure: failure,
            tiles_needed: needed,
            path: None,
        });
    }
    let (SnapOutcome::Found(from), SnapOutcome::Found(to)) = (&start, &end) else {
        return Ok(Outcome {
            status: "Incomplete".to_string(),
            snap_failure: failure,
            tiles_needed: Vec::new(),
            path: None,
        });
    };
    let path = query
        .path(from, to, path_filter)
        .map_err(|e| e.to_string())?;
    let (status, tiles) = match &path.status {
        PathStatus::Complete => ("Complete", Vec::new()),
        PathStatus::Incomplete => ("Incomplete", Vec::new()),
        PathStatus::NeedTiles(tiles) => ("NeedTiles", tiles.clone()),
    };
    Ok(Outcome {
        status: status.to_string(),
        snap_failure: None,
        tiles_needed: tiles,
        path: Some(path),
    })
}

/// Runs a named query with its own filter for both snaps and the search.
///
/// # Errors
/// Returns a message for an adapter error.
pub fn run_named(nav: &NavWorld, scene: &Scene, def: &QueryDef) -> Result<Outcome, String> {
    let mut query = nav.query(MAX_NODES).map_err(|e| e.to_string())?;
    query.heuristic_scale = std::env::var("SPIKE_HSCALE").ok().and_then(|v| v.parse().ok());
    let snap_filter = SpikeFilter::from_def(scene.filter(&def.filter), 0.0);
    let wait_cost = def.link_wait_seconds * scene.reference_speed;
    let path_filter = SpikeFilter::from_def(scene.filter(&def.filter), wait_cost);
    run_with(&mut query, def, &snap_filter, &path_filter)
}

/// Metrics-schema JSON of a query result.
#[must_use]
pub fn outcome_json(def: &QueryDef, world: u32, outcome: &Outcome) -> Value {
    obj(vec![
        ("name", text(&def.name)),
        ("world", num(world)),
        ("filter", text(&def.filter)),
        ("status", text(&outcome.status)),
        ("polyCount", num_usize(outcome.poly_count())),
        ("cornerCount", num_usize(outcome.corner_count())),
        ("lengthYd", num_or_null(f64::from(outcome.length()))),
        (
            "areasVisited",
            Value::Arr(outcome.areas().iter().map(|a| num(*a)).collect()),
        ),
        (
            "usesLink",
            outcome.uses_link().map_or(Value::Null, |id| num(id)),
        ),
        ("costUnits", num_or_null(f64::from(outcome.cost()))),
        (
            "tilesNeeded",
            Value::Arr(
                outcome
                    .tiles_needed
                    .iter()
                    .map(|t| Value::Arr(vec![num(t.x), num(t.y)]))
                    .collect(),
            ),
        ),
        (
            "snapFailure",
            outcome.snap_failure.as_deref().map_or(Value::Null, text),
        ),
        (
            "outOfNodes",
            Value::Bool(outcome.path.as_ref().is_some_and(|p| p.out_of_nodes)),
        ),
        (
            "bufferTooSmall",
            Value::Bool(outcome.path.as_ref().is_some_and(|p| p.buffer_too_small)),
        ),
        (
            "cornerAreas",
            Value::Arr(outcome.path.as_ref().map_or_else(Vec::new, |p| {
                p.corners.iter().map(|c| num(c.enters_area)).collect()
            })),
        ),
    ])
}
