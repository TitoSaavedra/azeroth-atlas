//! Progress reporting. The coordinator thread calls [`Progress::tick`]; worker threads never log progress.

use std::time::{Duration, Instant};

/// Emits one progress event at most once per interval, and always on completion.
#[derive(Debug)]
pub struct Progress {
    event: &'static str,
    stage: &'static str,
    total: usize,
    interval: Duration,
    last_emitted: Option<Instant>,
}

impl Progress {
    /// Creates a progress reporter for one stage.
    ///
    /// # Arguments
    ///
    /// * `event` - The event name, for example `terrain.progress`.
    /// * `stage` - The stage name logged with each event, for example `terrain`.
    /// * `total` - The number of units the stage will process.
    ///
    /// # Returns
    ///
    /// The reporter. The first tick always emits.
    pub fn new(event: &'static str, stage: &'static str, total: usize) -> Self {
        Self {
            event,
            stage,
            total,
            interval: Duration::from_secs(1),
            last_emitted: None,
        }
    }

    /// Reports how many units are done. Emits at most once per second, and always when all units are done.
    ///
    /// # Arguments
    ///
    /// * `done` - Units completed so far.
    pub fn tick(&mut self, done: usize) {
        let finished = done >= self.total;
        let due = self
            .last_emitted
            .is_none_or(|last| last.elapsed() >= self.interval);
        if !(due || finished) {
            return;
        }
        self.last_emitted = Some(Instant::now());
        tracing::info!(
            event = self.event,
            stage = self.stage,
            done,
            total = self.total
        );
    }
}
