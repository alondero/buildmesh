use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use tauri::AppHandle;

use crate::companion::{CompanionState, CompanionTask};
use crate::db;
use crate::db::mesh_room::{RoomAppendOutcome, ROOM_MESSAGE_ID_MAX_BYTES, ROOM_TEXT_MAX_BYTES};
use crate::diagnostics::ipc::IpcEmitter;
use crate::http::events::{emit, EventMsg};
use crate::models::{
    MeshRoomMessageEvent, RoomMessage, RoomMessageKind, RoomRecipient, RoomRecipientKind,
    RoomSendFailure, RoomSendOutcome,
};

#[cfg(test)]
#[path = "mesh_room_tests.rs"]
mod tests;

pub const ROOM_CONTEXT_MESSAGES: usize = 12;

pub const ROOM_CONTEXT_MAX_BYTES: usize = 32_000;

pub const ROOM_SEND_MAX_RECIPIENTS: usize = 32;

const ROOM_AUTHOR_MAX_BYTES: usize = 200;
const ROOM_CONTEXT_TEXT_LIMIT: usize = 400;
const ROOM_CHOICES_MAX: usize = 32;
const ROOM_CHOICE_MAX_BYTES: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoomError {
    Invalid(String),
    NotFound(String),
    Unavailable(String),
    Internal(String),
}

impl RoomError {
    pub fn status(&self) -> &'static str {
        match self {
            Self::Invalid(_) => "400 Bad Request",
            Self::NotFound(_) => "404 Not Found",
            Self::Unavailable(_) => "503 Service Unavailable",
            Self::Internal(_) => "500 Internal Server Error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Invalid(message)
            | Self::NotFound(message)
            | Self::Unavailable(message)
            | Self::Internal(message) => message,
        }
    }
}

impl fmt::Display for RoomError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl From<RoomError> for String {
    fn from(error: RoomError) -> Self {
        error.message().to_string()
    }
}

impl From<String> for RoomError {
    fn from(message: String) -> Self {
        Self::Internal(message)
    }
}

pub fn list(mesh_id: i64) -> Result<Vec<RoomMessage>, RoomError> {
    require_mesh(mesh_id)?;
    db::list_room_messages(mesh_id).map_err(db_error)
}

pub fn record(
    app: &AppHandle,
    mesh_id: i64,
    message: RoomMessage,
    replace: bool,
    drop_ids: Vec<String>,
) -> Result<RoomAppendOutcome, RoomError> {
    validate(&message)?;
    require_mesh(mesh_id)?;
    let outcome =
        db::append_room_message(mesh_id, &message, replace, &drop_ids).map_err(db_error)?;
    if outcome.changed {
        let stored = if replace {
            message
        } else {
            db::room_message(mesh_id, &message.id)
                .map_err(db_error)?
                .unwrap_or(message)
        };
        announce(app, mesh_id, &stored, &outcome.dropped);
        crate::services::relay::observe_channel(app, mesh_id, &stored);
    }
    Ok(outcome)
}

pub fn room_context(mesh_id: i64) -> Result<String, RoomError> {
    let messages = db::list_room_messages(mesh_id).map_err(db_error)?;
    let window = &messages[messages.len().saturating_sub(ROOM_CONTEXT_MESSAGES)..];
    let mut kept: Vec<(serde_json::Value, usize)> = Vec::with_capacity(window.len());
    let mut bytes = 2;
    for message in window.iter().rev() {
        let entry = context_entry(message, ROOM_CONTEXT_TEXT_LIMIT);
        let entry_bytes = entry.to_string().len() + 1;
        if !kept.is_empty() && bytes + entry_bytes > ROOM_CONTEXT_MAX_BYTES {
            break;
        }
        bytes += entry_bytes;
        kept.push((entry, entry_bytes));
    }
    for (message, (entry, entry_bytes)) in window.iter().rev().zip(&mut kept) {
        if entry["shortened"] != true {
            continue;
        }
        let spare = ROOM_CONTEXT_MAX_BYTES.saturating_sub(bytes) + *entry_bytes;
        let Some((longer, longer_bytes)) = longest_entry(message, spare) else {
            break;
        };
        bytes = bytes + longer_bytes - *entry_bytes;
        *entry = longer;
        *entry_bytes = longer_bytes;
    }
    let entries: Vec<_> = kept.into_iter().rev().map(|(entry, _)| entry).collect();
    serde_json::to_string(&entries).map_err(|error| RoomError::Internal(error.to_string()))
}

fn longest_entry(message: &RoomMessage, spare: usize) -> Option<(serde_json::Value, usize)> {
    let mut limit = message.text.len();
    while limit > ROOM_CONTEXT_TEXT_LIMIT {
        let entry = context_entry(message, limit);
        let bytes = entry.to_string().len() + 1;
        if bytes <= spare {
            return Some((entry, bytes));
        }
        limit = (limit / 4 * 3).min(spare);
    }
    None
}

pub async fn send(
    app: &AppHandle,
    companion: &CompanionState,
    mesh_id: i64,
    body: String,
    recipients: Vec<RoomRecipient>,
) -> Result<RoomSendOutcome, RoomError> {
    let body = validate_send(&body, &recipients)?;
    crate::blocking::run_blocking_typed("mesh_room_send_mesh", move || require_mesh(mesh_id))
        .await?;
    let sent_at = now_ms();
    let mut failures = Vec::new();
    let mut companion_task = None;
    for recipient in recipients {
        match recipient.kind {
            RoomRecipientKind::Node => match recipient.node_id {
                Some(node_id) => {
                    let delivery =
                        deliver_to_node(app, mesh_id, node_id, &body, sent_at, Sender::User).await;
                    if let Err((target, message)) =
                        delivery.and_then(|delivered| delivered.recorded())
                    {
                        failures.push(RoomSendFailure {
                            target,
                            node_id: Some(node_id),
                            message,
                        });
                    }
                }
                None => failures.push(RoomSendFailure {
                    target: "Agent Node".to_string(),
                    node_id: None,
                    message: "Choose an Agent Node to receive the message.".to_string(),
                }),
            },
            RoomRecipientKind::Assistant => {
                match start_companion(app, companion, mesh_id, &body, false).await {
                    Ok(task) => companion_task = Some(task),
                    Err(message) => failures.push(RoomSendFailure {
                        target: "Companion".to_string(),
                        node_id: None,
                        message,
                    }),
                }
            }
        }
    }
    Ok(RoomSendOutcome {
        failures,
        companion_task,
    })
}

pub fn record_companion_task(app: &AppHandle, task: &CompanionTask) {
    let app = app.clone();
    let task = task.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = crate::commands::run_blocking("mesh_room_companion", move || {
            record_companion_task_blocking(&app, &task)
        })
        .await
        {
            tracing::warn!(%error, "Companion's room messages could not be recorded");
        }
    });
}

#[derive(Clone, Copy)]
enum Sender {
    User,
    Companion,
}

pub async fn deliver_from_companion(
    app: &AppHandle,
    mesh_id: i64,
    node_id: i64,
    body: &str,
) -> Result<Option<String>, String> {
    deliver_to_node(app, mesh_id, node_id, body, now_ms(), Sender::Companion)
        .await
        .map(Delivered::note)
        .map_err(|(_, message)| message)
}

pub(crate) async fn deliver_from_relay(
    app: &AppHandle,
    mesh_id: i64,
    node_id: i64,
    body: &str,
    sent_at: i64,
) -> Result<Delivered, (String, String)> {
    deliver_to_node(app, mesh_id, node_id, body, sent_at, Sender::User).await
}

#[derive(Debug, Default)]
pub(crate) struct Delivered {
    pub name: String,
    pub receipt: Option<String>,
    pub unrecorded: Option<(String, String)>,
}

impl Delivered {
    pub(crate) fn recorded(&self) -> Result<(), (String, String)> {
        match &self.unrecorded {
            Some((target, error)) => Err((
                target.clone(),
                format!("Delivered, but the room could not record it: {error}"),
            )),
            None => Ok(()),
        }
    }

    pub(crate) fn note(self) -> Option<String> {
        match self.unrecorded {
            Some(_) => Some("Delivered, but the conversation could not record it".to_string()),
            None => self.receipt,
        }
    }
}

const ACTION_TEXT_MAX_BYTES: usize = 4_096;

fn bounded_text(text: String) -> String {
    if text.len() <= ACTION_TEXT_MAX_BYTES {
        return text;
    }
    let mut end = ACTION_TEXT_MAX_BYTES - '…'.len_utf8();
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

pub fn action_message(
    task_id: &str,
    index: usize,
    at: i64,
    action: &crate::models::RoomAction,
) -> RoomMessage {
    RoomMessage {
        id: format!("action/{task_id}/{index}"),
        author: "Companion".to_string(),
        kind: RoomMessageKind::Assistant,
        text: bounded_text(crate::companion::actions::card_text(action)),
        at,
        node_id: None,
        recipient: None,
        recipient_node_id: None,
        receipt: None,
        event: None,
        status: None,
        choices: None,
        request_key: None,
        pr: None,
        circuit: None,
        action: Some(action.clone()),
    }
}

async fn deliver_to_node(
    app: &AppHandle,
    mesh_id: i64,
    node_id: i64,
    body: &str,
    sent_at: i64,
    sender: Sender,
) -> Result<Delivered, (String, String)> {
    let app_for_work = app.clone();
    let text = body.to_string();
    let delivered = crate::commands::run_blocking("mesh_room_handover", move || {
        let node = db::get_agent_node_by_id(node_id).map_err(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => {
                "The selected node is no longer in this mesh.".to_string()
            }
            other => other.to_string(),
        })?;
        if node.mesh_id != mesh_id {
            return Err("The selected node is no longer in this mesh.".to_string());
        }
        let name = node.name.clone();
        let receipt = crate::agent::process::handover_to_node_blocking(
            &app_for_work,
            node_id,
            text,
            Some(mesh_id),
        )?;
        Ok((name, receipt))
    })
    .await
    .map_err(|message| (format!("Node {node_id}"), message))?;

    let (name, receipt) = delivered;
    let (author, kind) = match sender {
        Sender::User => ("You", RoomMessageKind::User),
        Sender::Companion => ("Companion", RoomMessageKind::Assistant),
    };
    let message = RoomMessage {
        id: uuid::Uuid::new_v4().to_string(),
        author: author.to_string(),
        kind,
        text: body.to_string(),
        at: sent_at,
        node_id: None,
        recipient: Some(name.clone()),
        recipient_node_id: Some(node_id),
        receipt: receipt.clone(),
        event: None,
        status: None,
        choices: None,
        request_key: None,
        pr: None,
        circuit: None,
        action: None,
    };
    let app_for_record = app.clone();
    let unrecorded = crate::commands::run_blocking("mesh_room_record", move || {
        record(&app_for_record, mesh_id, message, false, Vec::new()).map_err(String::from)
    })
    .await
    .err()
    .map(|error| (name.clone(), error));
    Ok(Delivered {
        name,
        receipt,
        unrecorded,
    })
}

pub(crate) async fn start_companion(
    app: &AppHandle,
    companion: &CompanionState,
    mesh_id: i64,
    body: &str,
    relay: bool,
) -> Result<CompanionTask, String> {
    let context =
        crate::blocking::run_blocking_typed("mesh_room_context", move || room_context(mesh_id))
            .await?;
    crate::commands::companion::start_companion_task(
        app,
        companion,
        body.to_string(),
        Some(mesh_id),
        Some(context),
        relay,
        None,
    )
}

fn record_companion_task_blocking(app: &AppHandle, task: &CompanionTask) -> Result<(), String> {
    emit(EventMsg::CompanionTaskUpdated {
        task: Box::new(task.clone()),
    });
    crate::services::relay::record_companion_task(app, task).map_err(String::from)?;
    let Some(mesh_id) = task.mesh_id else {
        return Ok(());
    };
    let at = now_ms();
    for message in companion_messages(task, at) {
        record(app, mesh_id, message, false, Vec::new()).map_err(String::from)?;
    }
    Ok(())
}

fn companion_messages(task: &CompanionTask, at: i64) -> Vec<RoomMessage> {
    if task.mesh_id.is_none() {
        return Vec::new();
    }
    let mut messages = vec![RoomMessage {
        id: format!("prompt/{}", task.id),
        author: "You".to_string(),
        kind: RoomMessageKind::User,
        text: task.prompt.clone(),
        at,
        node_id: None,
        recipient: Some("Companion".to_string()),
        recipient_node_id: None,
        receipt: None,
        event: None,
        status: None,
        choices: None,
        request_key: None,
        pr: None,
        circuit: None,
        action: None,
    }];
    let spoken = task
        .response
        .clone()
        .or_else(|| task.error.clone())
        .or_else(|| (task.status == "cancelled").then(|| "Task cancelled.".to_string()));
    if let Some(text) = spoken {
        messages.push(RoomMessage {
            id: format!("companion/{}/{}", task.id, task.revision),
            author: "Companion".to_string(),
            kind: RoomMessageKind::Assistant,
            text,
            at,
            node_id: None,
            recipient: None,
            recipient_node_id: None,
            receipt: None,
            event: None,
            status: None,
            choices: None,
            request_key: None,
            pr: None,
            circuit: None,
            action: None,
        });
    }
    messages
}

fn announce(app: &AppHandle, mesh_id: i64, message: &RoomMessage, dropped: &[String]) {
    let _ = app.emit_ipc(
        "mesh-room-message",
        MeshRoomMessageEvent {
            mesh_id,
            message: message.clone(),
            dropped: dropped.to_vec(),
        },
    );
    emit(EventMsg::MeshRoomUpdated { mesh_id });
}

fn validate(message: &RoomMessage) -> Result<(), RoomError> {
    if message.id.trim().is_empty() || message.id.len() > ROOM_MESSAGE_ID_MAX_BYTES {
        return Err(RoomError::Invalid(format!(
            "A room message needs an id of 1 to {ROOM_MESSAGE_ID_MAX_BYTES} bytes."
        )));
    }
    if message.author.trim().is_empty() || message.author.len() > ROOM_AUTHOR_MAX_BYTES {
        return Err(RoomError::Invalid(format!(
            "A room message needs an author of 1 to {ROOM_AUTHOR_MAX_BYTES} bytes."
        )));
    }
    if message.text.len() > ROOM_TEXT_MAX_BYTES {
        return Err(RoomError::Invalid(format!(
            "A room message is at most {ROOM_TEXT_MAX_BYTES} bytes."
        )));
    }
    if message.choices.as_ref().is_some_and(|choices| {
        choices.len() > ROOM_CHOICES_MAX
            || choices
                .iter()
                .any(|choice| choice.len() > ROOM_CHOICE_MAX_BYTES)
    }) {
        return Err(RoomError::Invalid(format!(
            "A question offers at most {ROOM_CHOICES_MAX} answers of {ROOM_CHOICE_MAX_BYTES} bytes."
        )));
    }
    Ok(())
}

pub(crate) fn validate_body(body: &str) -> Result<String, RoomError> {
    let body = body.trim();
    if body.is_empty() {
        return Err(RoomError::Invalid("Enter a message first.".to_string()));
    }
    if body.len() > ROOM_TEXT_MAX_BYTES {
        return Err(RoomError::Invalid(format!(
            "A message is at most {ROOM_TEXT_MAX_BYTES} bytes."
        )));
    }
    Ok(body.to_string())
}

fn validate_send(body: &str, recipients: &[RoomRecipient]) -> Result<String, RoomError> {
    let body = validate_body(body)?;
    if recipients.is_empty() {
        return Err(RoomError::Invalid(
            "Choose who the message goes to.".to_string(),
        ));
    }
    if recipients.len() > ROOM_SEND_MAX_RECIPIENTS {
        return Err(RoomError::Invalid(format!(
            "A message goes to at most {ROOM_SEND_MAX_RECIPIENTS} recipients."
        )));
    }
    Ok(body)
}

pub(crate) fn require_mesh(mesh_id: i64) -> Result<(), RoomError> {
    db::get_mesh_by_id(mesh_id)
        .map(|_| ())
        .map_err(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => {
                RoomError::NotFound(format!("Mesh not found: {mesh_id}"))
            }
            other => db_error(other),
        })
}

fn context_entry(message: &RoomMessage, limit: usize) -> serde_json::Value {
    let shortened = crate::coordinator::reads::clip(&message.text, limit);
    let mut entry = json!({
        "author": message
            .node_id
            .and_then(current_name)
            .unwrap_or_else(|| message.author.clone()),
        "text": shortened.as_deref().unwrap_or(&message.text),
    });
    if shortened.is_some() {
        entry["shortened"] = json!(true);
    }
    if let Some(to) = message
        .recipient_node_id
        .and_then(current_name)
        .or_else(|| message.recipient.clone())
    {
        entry["to"] = json!(to);
    }
    entry
}

fn current_name(node_id: i64) -> Option<String> {
    db::get_agent_node_by_id(node_id).ok().map(|node| node.name)
}

pub(crate) fn db_error(error: rusqlite::Error) -> RoomError {
    if db::error::is_busy_error(&error) {
        RoomError::Unavailable(db::READER_POOL_BUSY_MESSAGE.to_string())
    } else {
        RoomError::Internal(error.to_string())
    }
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}
