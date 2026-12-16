//! The pure route planner crate: owner of the C5 request, response, error and health types.
//!
//! The crate does no I/O, starts no thread and reads no clock of its own: time comes from an injected
//! [`Clock`]. Every coordinate is in frame F (the world frame of the map tiles). The shapes of
//! `POST /v1/route` and of the health report live in [`api`], the types shared by the planner stages in
//! [`model`] and the deadline in [`clock`].

pub mod api;
pub mod clock;
pub mod model;

pub use api::{MapStatus, PlanError, Residency, parse_request};
pub use clock::{Clock, Deadline};
pub use model::PlanStats;
