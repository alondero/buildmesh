use crate::models::{RoomEvent, RoomMessage, RoomMessageKind, RoomPullRequestState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[cfg(test)]
#[path = "mesh_room_report_tests.rs"]
mod tests;

const HOUR_MS: i64 = 60 * 60 * 1000;
const REPORT_TEXT_CHARS: usize = 400;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportWindow {
    Hour,
    #[default]
    Today,
    Day,
}

impl ReportWindow {
    pub fn since(self, now_ms: i64) -> i64 {
        match self {
            Self::Hour => now_ms - HOUR_MS,
            Self::Day => now_ms - 24 * HOUR_MS,
            Self::Today => start_of_local_day(now_ms).unwrap_or(now_ms - 24 * HOUR_MS),
        }
    }
}

fn start_of_local_day(now_ms: i64) -> Option<i64> {
    use chrono::TimeZone;
    let now = chrono::Local.timestamp_millis_opt(now_ms).single()?;
    let midnight = now.date_naive().and_hms_opt(0, 0, 0)?;
    Some(
        midnight
            .and_local_timezone(chrono::Local)
            .earliest()?
            .timestamp_millis(),
    )
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct CircuitCounts {
    pub completed: usize,
    pub failed: usize,
    pub cancelled: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoomDigest {
    pub merged: Vec<RoomMessage>,
    pub opened: Vec<RoomMessage>,
    pub questions: Vec<RoomMessage>,
    pub finished: Vec<RoomMessage>,
    pub failed: Vec<RoomMessage>,
    pub circuits: CircuitCounts,
    pub updates: usize,
}

pub fn event_of(message: &RoomMessage) -> Option<RoomEvent> {
    if message.event.is_some() {
        return message.event;
    }
    let id = message.id.as_str();
    if id.starts_with("status/") {
        return Some(if id.ends_with("/awaiting_input") {
            RoomEvent::Question
        } else {
            RoomEvent::Status
        });
    }
    if id.starts_with("transcript/") {
        return Some(RoomEvent::Transcript);
    }
    if id.starts_with("pr/") || id.starts_with("pr-merged/") || id.starts_with("pr-closed/") {
        return Some(RoomEvent::Pr);
    }
    id.starts_with("circuit/").then_some(RoomEvent::Circuit)
}

fn newest_first(mut messages: Vec<RoomMessage>) -> Vec<RoomMessage> {
    messages.sort_by_key(|message| std::cmp::Reverse(message.at));
    messages
}

fn keep_latest<K: PartialEq>(kept: &mut Vec<(K, RoomMessage)>, key: K, message: &RoomMessage) {
    match kept.iter_mut().find(|(existing, _)| *existing == key) {
        Some(entry) => entry.1 = message.clone(),
        None => kept.push((key, message.clone())),
    }
}

fn values<K>(kept: Vec<(K, RoomMessage)>) -> Vec<RoomMessage> {
    newest_first(kept.into_iter().map(|(_, message)| message).collect())
}

#[derive(PartialEq)]
enum Speaker {
    Node(i64),
    Author(String),
}

fn speaker(message: &RoomMessage) -> Speaker {
    message
        .node_id
        .map_or_else(|| Speaker::Author(message.author.clone()), Speaker::Node)
}

pub fn digest(messages: &[RoomMessage], since: i64, until: i64) -> RoomDigest {
    let mut merged = Vec::new();
    let mut opened = Vec::new();
    let mut settled = std::collections::HashSet::new();
    let mut questions = Vec::new();
    let mut finished = Vec::new();
    let mut failed = Vec::new();
    let mut circuits = CircuitCounts::default();
    let mut updates = 0;
    for message in messages {
        let event = event_of(message);
        let pr = message.pr.as_ref().filter(|_| event == Some(RoomEvent::Pr));
        if let Some(pr) = pr {
            if pr.state != RoomPullRequestState::Open {
                settled.insert(pr.number);
            }
        }
        if message.at <= since || message.at > until {
            continue;
        }
        let status = message.status.as_deref();
        match (event, pr, message.circuit.as_ref()) {
            (Some(RoomEvent::Pr), Some(pr), _) => match pr.state {
                RoomPullRequestState::Merged => keep_latest(&mut merged, pr.number, message),
                RoomPullRequestState::Open => keep_latest(&mut opened, pr.number, message),
                RoomPullRequestState::Closed => {}
            },
            (Some(RoomEvent::Question), _, _) => {
                keep_latest(&mut questions, speaker(message), message)
            }
            (Some(RoomEvent::Status), _, _) => match status {
                Some("completed" | "ready") => {
                    keep_latest(&mut finished, speaker(message), message)
                }
                Some("error" | "lost") => keep_latest(&mut failed, speaker(message), message),
                _ => {}
            },
            (Some(RoomEvent::Circuit), _, Some(run)) => match run.state.as_str() {
                "completed" => circuits.completed += 1,
                "failed" => circuits.failed += 1,
                "cancelled" => circuits.cancelled += 1,
                _ => {}
            },
            _ if matches!(
                message.kind,
                RoomMessageKind::Node | RoomMessageKind::Assistant
            ) =>
            {
                updates += 1
            }
            _ => {}
        }
    }
    opened.retain(|(number, _)| !settled.contains(number));
    RoomDigest {
        merged: values(merged),
        opened: values(opened),
        questions: values(questions),
        finished: values(finished),
        failed: values(failed),
        circuits,
        updates,
    }
}

fn open_now(messages: &[RoomMessage]) -> Vec<RoomMessage> {
    digest(messages, i64::MIN, i64::MAX).opened
}

fn pull_request(message: &RoomMessage) -> Value {
    let pr = message.pr.as_ref();
    json!({
        "number": pr.map(|pr| pr.number),
        "title": pr.map(|pr| pr.title.as_str()),
        "url": pr.map(|pr| pr.url.as_str()),
        "node": message.author,
        "node_id": message.node_id,
        "at_ms": message.at,
    })
}

fn node_line(message: &RoomMessage) -> Value {
    json!({
        "node": message.author,
        "node_id": message.node_id,
        "text": message.text.chars().take(REPORT_TEXT_CHARS).collect::<String>(),
        "at_ms": message.at,
    })
}

fn listed(messages: &[RoomMessage], entry: fn(&RoomMessage) -> Value) -> Vec<Value> {
    messages.iter().map(entry).collect()
}

pub fn summarize(messages: &[RoomMessage], window: ReportWindow, now_ms: i64) -> Value {
    let since = window.since(now_ms);
    let digest = digest(messages, since, now_ms);
    let open = open_now(messages);
    let runs = digest.circuits;
    json!({
        "window": window,
        "since_ms": since,
        "until_ms": now_ms,
        "pull_requests": {
            "merged_count": digest.merged.len(),
            "opened_count": digest.opened.len(),
            "open_now_count": open.len(),
            "merged": listed(&digest.merged, pull_request),
            "opened": listed(&digest.opened, pull_request),
            "open_now": listed(&open, pull_request),
        },
        "circuit_runs": {
            "total": runs.completed + runs.failed + runs.cancelled,
            "completed": runs.completed,
            "failed": runs.failed,
            "cancelled": runs.cancelled,
        },
        "questions": listed(&digest.questions, node_line),
        "finished": listed(&digest.finished, node_line),
        "failed": listed(&digest.failed, node_line),
        "updates": digest.updates,
        "source": format!(
            "The Mesh's Channel record, which keeps its latest {} messages. Buildmesh records node status, pull requests and Circuit Runs in it in the background.",
            crate::db::mesh_room::ROOM_RETENTION
        ),
    })
}

pub fn report(mesh_id: i64, window: ReportWindow, now_ms: i64) -> Result<Value, String> {
    let messages = super::mesh_room::list(mesh_id).map_err(String::from)?;
    Ok(summarize(&messages, window, now_ms))
}
