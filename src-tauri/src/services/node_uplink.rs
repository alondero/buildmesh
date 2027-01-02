use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::agent::capabilities::StructuredChat;
use crate::agent::process::PROCESS_REGISTRY;
use crate::coordinator::drive::{self, DriveError};
use crate::coordinator::enrichment;
use crate::models::{AgentNode, SessionStatus};
use crate::read_outcome::{ReadOutcome, Unavailable};
use crate::services::transcript_reader::uplink::{self, Projection, UplinkEntry};
use crate::services::transcript_reader::UnavailableReason;

const OUTPUT_ACTIVE_MS: u128 = 5_000;
const MISSING_AFTER_MS: i64 = 60_000;
const BEHIND_AFTER_MS: i64 = 900_000;
const BEHIND_MALFORMED_AFTER_MS: i64 = 180_000;
const UNREADABLE_AFTER_MS: i64 = 4_000;
const FAILURE_GAP_MS: i64 = 12_000;
pub const MAX_PROMPT_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Default, Deserialize, TS)]
#[ts(export, export_to = "UplinkRequest.ts")]
#[serde(default)]
pub struct UplinkRequest {
    pub revision: Option<String>,
    pub since: Option<String>,
    #[ts(as = "Option<i32>")]
    pub turns: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "UplinkSync.ts")]
pub enum UplinkSync {
    Following,
    Behind,
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export, export_to = "NodeUplink.ts")]
pub struct NodeUplink {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub structured_chat: StructuredChat,
    pub status: SessionStatus,
    #[ts(type = "number")]
    pub observed_at_ms: i64,
    #[ts(type = "number | null")]
    pub status_since_ms: Option<i64>,
    #[ts(type = "number | null")]
    pub updated_at_ms: Option<i64>,
    pub revision: String,
    pub unchanged: bool,
    pub since: Option<String>,
    pub entries: Vec<UplinkEntry>,
    pub has_earlier: bool,
    pub unavailable: Option<UnavailableReason>,
    pub sync: UplinkSync,
    pub read_only: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct Signals {
    running: bool,
    output_quiet: Option<u128>,
    running_for: i64,
}

fn sync(signals: Signals, read: Result<Recorded, Failed>) -> UplinkSync {
    let printing = signals.running
        && signals
            .output_quiet
            .is_some_and(|quiet| quiet < OUTPUT_ACTIVE_MS);
    match read {
        Err(failed) if is_broken(failed.reason) => {
            if failed.lasted >= UNREADABLE_AFTER_MS {
                UplinkSync::Unreadable
            } else {
                UplinkSync::Following
            }
        }
        Err(failed) if failed.reason == UnavailableReason::Unsupported => UplinkSync::Following,
        _ if !printing => UplinkSync::Following,
        Err(_) if signals.running_for > MISSING_AFTER_MS => UplinkSync::Behind,
        Err(_) => UplinkSync::Following,
        Ok(recorded) => {
            let allowed = if recorded.malformed && !recorded.mid_step {
                BEHIND_MALFORMED_AFTER_MS
            } else {
                BEHIND_AFTER_MS
            };
            if recorded.age.min(signals.running_for) > allowed {
                UplinkSync::Behind
            } else {
                UplinkSync::Following
            }
        }
    }
}

fn is_broken(reason: UnavailableReason) -> bool {
    matches!(
        reason,
        UnavailableReason::ShapeChanged | UnavailableReason::Unreadable
    )
}

#[derive(Debug, Clone, Copy)]
struct Recorded {
    age: i64,
    mid_step: bool,
    malformed: bool,
}

#[derive(Debug, Clone, Copy)]
struct Failed {
    reason: UnavailableReason,
    lasted: i64,
}

#[derive(Debug, Clone, Copy)]
struct Failing {
    since: i64,
    last: i64,
}

#[derive(Debug, Default)]
struct Watch {
    revision: Option<String>,
    moved_at: i64,
    failing: Option<Failing>,
}

impl Watch {
    fn observe(
        &mut self,
        projection: Result<&Projection, UnavailableReason>,
        now_ms: i64,
    ) -> Result<Recorded, Failed> {
        let projection = match projection {
            Ok(projection) => projection,
            Err(reason) => {
                if !is_broken(reason) {
                    self.failing = None;
                    return Err(Failed { reason, lasted: 0 });
                }
                let since = self
                    .failing
                    .filter(|failing| now_ms - failing.last <= FAILURE_GAP_MS)
                    .map_or(now_ms, |failing| failing.since);
                self.failing = Some(Failing {
                    since,
                    last: now_ms,
                });
                return Err(Failed {
                    reason,
                    lasted: now_ms - since,
                });
            }
        };
        self.failing = None;
        if self.revision.as_ref() != Some(&projection.revision) {
            self.moved_at = match self.revision {
                Some(_) => now_ms,
                None => projection.updated_at_ms.unwrap_or(now_ms).min(now_ms),
            };
            self.revision = Some(projection.revision.clone());
        }
        Ok(Recorded {
            age: now_ms - self.moved_at,
            mid_step: projection.mid_step,
            malformed: projection.malformed,
        })
    }
}

const MAX_WATCHED: usize = 256;

static WATCHED: LazyLock<Mutex<HashMap<(i64, usize), Watch>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn observe(
    node_id: i64,
    turns: usize,
    projection: Result<&Projection, UnavailableReason>,
    now_ms: i64,
) -> Result<Recorded, Failed> {
    let mut watched = WATCHED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let key = (node_id, turns);
    if watched.len() >= MAX_WATCHED && !watched.contains_key(&key) {
        watched.clear();
    }
    watched.entry(key).or_default().observe(projection, now_ms)
}

fn compose(
    node: &AgentNode,
    request: &UplinkRequest,
    projection: Result<&Projection, UnavailableReason>,
    recorded: Result<Recorded, Failed>,
    output_quiet: Option<u128>,
    now_ms: i64,
) -> NodeUplink {
    let adapter = crate::agent::provider::resolve_node_provider(node).adapter();
    let descriptor = adapter.descriptor();
    let status_since_ms = node.status_changed_at.map(|at| at.timestamp_millis());
    let signals = Signals {
        running: node.status == SessionStatus::Running,
        output_quiet,
        running_for: status_since_ms.map_or(0, |since| now_ms - since),
    };
    let mut answer = NodeUplink {
        node_id: node.id,
        structured_chat: descriptor.structured_chat,
        status: node.status,
        observed_at_ms: now_ms,
        status_since_ms,
        updated_at_ms: None,
        revision: String::new(),
        unchanged: false,
        since: None,
        entries: Vec::new(),
        has_earlier: false,
        unavailable: None,
        sync: sync(signals, recorded),
        read_only: descriptor
            .person_submits_prompts
            .then(|| crate::agent::prompt_delivery::person_submits_prompts(&adapter.ui().label)),
    };
    let projection = match projection {
        Ok(projection) => projection,
        Err(reason) => {
            answer.unavailable = Some(reason);
            return answer;
        }
    };
    answer.updated_at_ms = projection.updated_at_ms;
    answer.revision = projection.revision.clone();
    answer.has_earlier = projection.has_earlier;
    if request.revision.as_deref() == Some(projection.revision.as_str()) {
        answer.unchanged = true;
        return answer;
    }
    let tail = request
        .since
        .as_deref()
        .and_then(|key| Some((key, uplink::since(&projection.entries, key)?)));
    (answer.since, answer.entries) = match tail {
        Some((key, entries)) => (Some(key.to_string()), entries.to_vec()),
        None => (None, projection.entries.clone()),
    };
    answer
}

pub fn read_blocking(node_id: i64, request: &UplinkRequest) -> Result<NodeUplink, Unavailable> {
    let node = ReadOutcome::absent_or_unavailable(crate::db::get_agent_node_by_id(node_id))
        .into_result()?;
    let turns = request
        .turns
        .unwrap_or(uplink::DEFAULT_TURNS)
        .clamp(1, uplink::MAX_TURNS);
    let projection = enrichment::transcript_uplink(&node, turns);
    let output_quiet = PROCESS_REGISTRY
        .get(&node_id)
        .and_then(|process| process.delivery_output.quiet_for())
        .map(|quiet| quiet.as_millis());
    let now_ms = chrono::Utc::now().timestamp_millis();
    let projection = projection.as_deref().map_err(|reason| *reason);
    let recorded = observe(node_id, turns, projection, now_ms);
    Ok(compose(
        &node,
        request,
        projection,
        recorded,
        output_quiet,
        now_ms,
    ))
}

const MAX_FILE_MATCHES: usize = 20;

pub fn files_blocking(node_id: i64, query: &str) -> Result<Vec<String>, Unavailable> {
    let node = ReadOutcome::absent_or_unavailable(crate::db::get_agent_node_by_id(node_id))
        .into_result()?;
    let folder = crate::env::node_working_path(&node).host_path;
    let files = crate::git::files::project_files(&folder).map_err(Unavailable::Read)?;
    Ok(rank_files(files, query))
}

fn rank_files(files: Vec<String>, query: &str) -> Vec<String> {
    let query = query.trim().replace('\\', "/").to_lowercase();
    let mut ranked: Vec<(usize, String)> = files
        .into_iter()
        .filter_map(|path| {
            let lower = path.to_lowercase();
            let name = lower.rsplit('/').next().unwrap_or(&lower);
            let rank = if name.starts_with(&query) {
                0
            } else if name.contains(&query) {
                1
            } else if lower.contains(&query) {
                2
            } else {
                return None;
            };
            Some((rank, path))
        })
        .collect();
    ranked.sort_by_key(|(rank, _)| *rank);
    ranked
        .into_iter()
        .take(MAX_FILE_MATCHES)
        .map(|(_, path)| path)
        .collect()
}

pub fn commands_blocking(
    node_id: i64,
) -> Result<crate::agent::command_catalog::HarnessCommands, Unavailable> {
    let node = ReadOutcome::absent_or_unavailable(crate::db::get_agent_node_by_id(node_id))
        .into_result()?;
    let mesh = ReadOutcome::absent_or_unavailable(crate::db::get_mesh_by_id(node.mesh_id))
        .into_result()?;
    let adapter = crate::agent::provider::resolve_node_provider(&node).adapter();
    let plan = node
        .launch_configuration
        .as_ref()
        .and_then(|configuration| configuration.resolved.as_ref());
    let profile = plan
        .map(|plan| plan.harness.clone())
        .or_else(|| crate::preferences::resolved_harness_profile(&node.provider));
    let folder = crate::env::node_working_path(&node).host_path;
    Ok(crate::agent::command_catalog::discover(
        adapter,
        &crate::agent::command_catalog::CommandTarget {
            folder: std::path::Path::new(&folder),
            executable: profile
                .as_ref()
                .and_then(|profile| profile.executable.as_deref()),
            runtime: node.env,
            wsl_distro: profile
                .as_ref()
                .and_then(|profile| profile.wsl_distro.as_deref()),
            login_home: plan
                .and_then(|plan| plan.harness_login.as_ref())
                .map(|login| login.home.as_str()),
            may_run_harness: !mesh.sandbox,
        },
    ))
}

#[derive(Debug, PartialEq, Eq)]
pub enum SendError {
    Invalid(String),
    Retry(String),
    Refused(String),
}

impl std::fmt::Display for SendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (Self::Invalid(message) | Self::Retry(message) | Self::Refused(message)) = self;
        f.write_str(message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "UplinkDelivery.ts")]
pub enum UplinkDelivery {
    Taken,
    Queued,
    Unconfirmed,
}

fn delivery(verdict: drive::Verdict, sent: Option<drive::SentPrompt>) -> UplinkDelivery {
    match sent {
        None if verdict == drive::Verdict::Delivered => UplinkDelivery::Taken,
        None => UplinkDelivery::Unconfirmed,
        Some(sent) if !sent.submitted => UplinkDelivery::Unconfirmed,
        Some(sent) if sent.prior_status == SessionStatus::Running => UplinkDelivery::Queued,
        Some(_) => UplinkDelivery::Taken,
    }
}

pub async fn send(node_id: i64, key: String, text: String) -> Result<UplinkDelivery, SendError> {
    if text.trim().is_empty() {
        return Err(SendError::Invalid("Write a message first.".to_string()));
    }
    if text.len() > MAX_PROMPT_BYTES {
        return Err(SendError::Invalid(format!(
            "That message is over {} KB. Put it in a file and mention the file.",
            MAX_PROMPT_BYTES / 1024
        )));
    }
    if key.trim().is_empty() || key.len() > 200 {
        return Err(SendError::Invalid(
            "The message has no valid idempotency key.".to_string(),
        ));
    }
    drive::drive_node_recorded_async(node_id, key, text)
        .await
        .map(|(outcome, sent)| delivery(outcome.verdict, sent))
        .map_err(refusal)
}

fn refusal(error: DriveError) -> SendError {
    match error {
        DriveError::NotLive => SendError::Refused(
            "This agent is not running. Restart it, then send again.".to_string(),
        ),
        DriveError::BlockedOnPermission => SendError::Refused(
            "Nothing was sent: the agent is waiting on a permission request. Answer it first."
                .to_string(),
        ),
        DriveError::UnsentInput(reason) => {
            SendError::Refused(format!("Nothing was sent: {reason}"))
        }
        DriveError::PersonSubmitsPrompts(harness) => SendError::Refused(
            crate::agent::prompt_delivery::person_submits_prompts(&harness),
        ),
        DriveError::KeyPayloadMismatch => SendError::Refused(
            "This message was already sent with different text. Send it again as a new message."
                .to_string(),
        ),
        DriveError::Backpressured => SendError::Retry(
            "The agent is not reading its input right now. Nothing was sent; try again."
                .to_string(),
        ),
        DriveError::InProgress => {
            SendError::Retry("This message is still being sent. Try again shortly.".to_string())
        }
        DriveError::LedgerUnavailable(reason) => {
            SendError::Retry(format!("The message could not be sent safely: {reason}"))
        }
        DriveError::WriteFailed(reason) => {
            SendError::Refused(format!("The message could not be written: {reason}"))
        }
    }
}

#[cfg(test)]
#[path = "node_uplink_tests.rs"]
mod tests;
