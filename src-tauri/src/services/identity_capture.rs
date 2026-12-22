use std::future::Future;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use crate::agent::process::PROCESS_REGISTRY;
use crate::db::SessionIdentity;

pub(crate) struct CaptureSchedule {
    pub fast_ms: &'static [u64],
    pub then_every_ms: u64,
    pub slow_polls: Option<usize>,
}

impl CaptureSchedule {
    fn delays(&self) -> impl Iterator<Item = u64> + use<> {
        self.fast_ms.iter().copied().chain(std::iter::repeat_n(
            self.then_every_ms,
            self.slow_polls.unwrap_or(usize::MAX),
        ))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Launch {
    pub generation_ms: Option<i64>,
    pub polling_since_ms: i64,
}

type Find = dyn Fn(Launch) -> Result<Option<String>, String> + Send + Sync;
type OnIdentity = dyn Fn(&str) -> Result<(), String> + Send + Sync;

struct Capture {
    node_id: i64,
    harness: &'static str,
    polling_since_ms: i64,
    launched: Option<u64>,
    find: Box<Find>,
    on_identity: Box<OnIdentity>,
}

#[derive(Debug, PartialEq, Eq)]
enum Attempt {
    Done,
    Pending,
    Replaced,
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Captured,
    ProcessGone,
    Replaced,
    GaveUp,
}

pub(crate) fn start(
    node_id: i64,
    harness: &'static str,
    schedule: CaptureSchedule,
    find: impl Fn(Launch) -> Result<Option<String>, String> + Send + Sync + 'static,
) {
    start_then(node_id, harness, schedule, find, |_| Ok(()));
}

pub(crate) fn start_then(
    node_id: i64,
    harness: &'static str,
    schedule: CaptureSchedule,
    find: impl Fn(Launch) -> Result<Option<String>, String> + Send + Sync + 'static,
    on_identity: impl Fn(&str) -> Result<(), String> + Send + Sync + 'static,
) {
    tauri::async_runtime::spawn(capture_launch(
        node_id,
        harness,
        schedule,
        find,
        on_identity,
    ));
}

fn capture_launch(
    node_id: i64,
    harness: &'static str,
    schedule: CaptureSchedule,
    find: impl Fn(Launch) -> Result<Option<String>, String> + Send + Sync + 'static,
    on_identity: impl Fn(&str) -> Result<(), String> + Send + Sync + 'static,
) -> impl Future<Output = Outcome> + Send {
    let capture = Capture::of_running_process(node_id, harness, find, on_identity);
    async move {
        capture
            .run(&schedule, |ms| {
                tokio::time::sleep(Duration::from_millis(ms))
            })
            .await
    }
}

fn live_incarnation(node_id: i64) -> Option<u64> {
    PROCESS_REGISTRY
        .get(&node_id)
        .filter(|process| process.reader_alive.load(Ordering::SeqCst))
        .map(|process| process.generation)
}

impl Capture {
    fn of_running_process(
        node_id: i64,
        harness: &'static str,
        find: impl Fn(Launch) -> Result<Option<String>, String> + Send + Sync + 'static,
        on_identity: impl Fn(&str) -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            node_id,
            harness,
            polling_since_ms: chrono::Utc::now().timestamp_millis(),
            launched: live_incarnation(node_id),
            find: Box::new(find),
            on_identity: Box::new(on_identity),
        }
    }

    fn process_is_running(&self) -> bool {
        self.launched.is_some() && live_incarnation(self.node_id) == self.launched
    }

    async fn run<S, F>(self, schedule: &CaptureSchedule, mut sleep: S) -> Outcome
    where
        S: FnMut(u64) -> F,
        F: Future<Output = ()>,
    {
        let (node_id, harness) = (self.node_id, self.harness);
        let polling_since_ms = self.polling_since_ms;
        let capture = Arc::new(self);
        let mut launch = None;
        let mut last_error = None;
        for delay in schedule.delays() {
            if launch.is_none() {
                match read_launch(node_id, polling_since_ms).await {
                    Ok(read) => launch = Some(read),
                    Err(error) => capture.record_failure(schedule, &mut last_error, error),
                }
            }
            sleep(delay).await;
            if !capture.process_is_running() {
                return Outcome::ProcessGone;
            }
            let Some(launch) = launch else { continue };
            let attempting = Arc::clone(&capture);
            let attempt = crate::blocking::run_blocking("identity_capture", move || {
                attempting.attempt(launch)
            })
            .await;
            match attempt {
                Ok(Attempt::Done) => return Outcome::Captured,
                Ok(Attempt::Replaced) => return Outcome::Replaced,
                Ok(Attempt::Pending) => last_error = None,
                Err(error) => capture.record_failure(schedule, &mut last_error, error),
            }
        }
        let reason = last_error.unwrap_or_else(|| "no matching session appeared".to_string());
        tracing::warn!("{harness} session capture: gave up for node {node_id}: {reason}");
        Outcome::GaveUp
    }

    fn record_failure(
        &self,
        schedule: &CaptureSchedule,
        last_error: &mut Option<String>,
        error: String,
    ) {
        let (node_id, harness) = (self.node_id, self.harness);
        if schedule.slow_polls.is_none() && last_error.is_none() {
            tracing::warn!("{harness} session capture: node {node_id}: {error}");
        } else {
            tracing::debug!("{harness} session capture: node {node_id}: {error}");
        }
        *last_error = Some(error);
    }

    fn attempt(&self, launch: Launch) -> Result<Attempt, String> {
        let node_id = self.node_id;
        match self.adopt_stored(launch)? {
            Attempt::Pending => {}
            settled => return Ok(settled),
        }
        let Some(id) = (self.find)(launch)? else {
            return self.adopt_stored(launch);
        };
        let node = crate::db::get_agent_node_by_id(node_id).map_err(|e| e.to_string())?;
        if !crate::db::recover_live_cli_session_id(&node, &id, launch.generation_ms)
            .map_err(|e| e.to_string())?
        {
            return match self.adopt_stored(launch)? {
                Attempt::Pending => Err(format!(
                    "session {id} was found but this node could not take it"
                )),
                settled => Ok(settled),
            };
        }
        PROCESS_REGISTRY.mark_cli_session_id_known(node_id);
        tracing::info!(
            "{} session capture: stored {id} for node {node_id}",
            self.harness
        );
        (self.on_identity)(&id)?;
        Ok(Attempt::Done)
    }

    fn adopt_stored(&self, launch: Launch) -> Result<Attempt, String> {
        let stored = crate::db::session_identity(self.node_id).map_err(|e| e.to_string())?;
        let Some(SessionIdentity {
            cli_session_id,
            generation_ms,
        }) = stored
        else {
            return Ok(Attempt::Replaced);
        };
        if generation_ms != launch.generation_ms {
            return Ok(Attempt::Replaced);
        }
        let Some(id) = cli_session_id else {
            return Ok(Attempt::Pending);
        };
        PROCESS_REGISTRY.mark_cli_session_id_known(self.node_id);
        (self.on_identity)(&id)?;
        Ok(Attempt::Done)
    }
}

async fn read_launch(node_id: i64, polling_since_ms: i64) -> Result<Launch, String> {
    crate::blocking::run_blocking("identity_capture_launch", move || {
        let generation_ms =
            crate::db::session_started_at_ms(node_id).map_err(|error| error.to_string())?;
        Ok(Launch {
            generation_ms,
            polling_since_ms,
        })
    })
    .await
}

#[cfg(test)]
#[path = "identity_capture_tests.rs"]
mod tests;
