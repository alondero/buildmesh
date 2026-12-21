use rusqlite::{params, Connection, OptionalExtension};
use std::error::Error;

use crate::models::{RoomEvent, RoomMessage, RoomMessageKind};

use super::{read_conn, write_conn, SqlResult};

#[cfg(test)]
#[path = "mesh_room_tests.rs"]
mod tests;

pub const ROOM_RETENTION: usize = 2000;

pub const ROOM_MESSAGE_ID_MAX_BYTES: usize = 200;

pub const ROOM_TEXT_MAX_BYTES: usize = 64 * 1024;

pub(crate) const MESH_ROOM_DDL: &str = "
    CREATE TABLE IF NOT EXISTS mesh_room_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mesh_id INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        author TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        at INTEGER NOT NULL,
        node_id INTEGER,
        recipient TEXT,
        recipient_node_id INTEGER,
        receipt TEXT,
        event TEXT,
        status TEXT,
        choices TEXT,
        request_key TEXT,
        pr TEXT,
        circuit TEXT,
        action TEXT,
        UNIQUE (mesh_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mesh_room_messages_mesh_at
        ON mesh_room_messages(mesh_id, at, id);
";

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RoomAppendOutcome {
    pub changed: bool,
    pub dropped: Vec<String>,
}

pub fn append_room_message(
    mesh_id: i64,
    message: &RoomMessage,
    replace: bool,
    drop_ids: &[String],
) -> SqlResult<RoomAppendOutcome> {
    let db = write_conn();
    append_room_message_inner(&db, mesh_id, message, replace, drop_ids)
}

pub(crate) fn append_room_message_inner(
    conn: &Connection,
    mesh_id: i64,
    message: &RoomMessage,
    replace: bool,
    drop_ids: &[String],
) -> SqlResult<RoomAppendOutcome> {
    let tx = conn.unchecked_transaction()?;
    let known = !replace
        && tx
            .query_row(
                "SELECT 1 FROM mesh_room_messages WHERE mesh_id = ?1 AND message_id = ?2",
                params![mesh_id, message.id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();

    let mut dropped = Vec::new();
    for id in drop_ids {
        let removed = tx.execute(
            "DELETE FROM mesh_room_messages WHERE mesh_id = ?1 AND message_id = ?2",
            params![mesh_id, id],
        )?;
        if removed > 0 {
            dropped.push(id.clone());
        }
    }

    if known {
        tx.commit()?;
        return Ok(RoomAppendOutcome {
            changed: !dropped.is_empty(),
            dropped,
        });
    }

    tx.execute(
        "DELETE FROM mesh_room_messages WHERE mesh_id = ?1 AND message_id = ?2",
        params![mesh_id, message.id],
    )?;
    tx.execute(
        "INSERT INTO mesh_room_messages (
            mesh_id, message_id, author, kind, text, at, node_id, recipient,
            recipient_node_id, receipt, event, status, choices, request_key, pr, circuit, action
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        params![
            mesh_id,
            message.id,
            message.author,
            message.kind.as_str(),
            message.text,
            message.at,
            message.node_id,
            message.recipient,
            message.recipient_node_id,
            message.receipt,
            message.event.map(RoomEvent::as_str),
            message.status,
            to_json(&message.choices)?,
            message.request_key,
            to_json(&message.pr)?,
            to_json(&message.circuit)?,
            to_json(&message.action)?,
        ],
    )?;
    tx.execute(
        "DELETE FROM mesh_room_messages
         WHERE mesh_id = ?1
           AND id NOT IN (
               SELECT id FROM mesh_room_messages
               WHERE mesh_id = ?1
               ORDER BY at DESC, id DESC
               LIMIT ?2
           )",
        params![mesh_id, ROOM_RETENTION as i64],
    )?;
    tx.commit()?;
    Ok(RoomAppendOutcome {
        changed: true,
        dropped,
    })
}

pub fn list_room_messages(mesh_id: i64) -> SqlResult<Vec<RoomMessage>> {
    let conn = read_conn()?;
    list_room_messages_inner(&conn, mesh_id)
}

pub(crate) fn list_room_messages_inner(
    conn: &Connection,
    mesh_id: i64,
) -> SqlResult<Vec<RoomMessage>> {
    let mut stmt = conn.prepare(
        "SELECT message_id, author, kind, text, at, node_id, recipient, recipient_node_id,
                receipt, event, status, choices, request_key, pr, circuit, action
         FROM mesh_room_messages
         WHERE mesh_id = ?1
         ORDER BY at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![mesh_id], row_message)?;
    rows.collect()
}

pub fn room_message(mesh_id: i64, message_id: &str) -> SqlResult<Option<RoomMessage>> {
    let conn = read_conn()?;
    room_message_inner(&conn, mesh_id, message_id)
}

pub(crate) fn room_message_inner(
    conn: &Connection,
    mesh_id: i64,
    message_id: &str,
) -> SqlResult<Option<RoomMessage>> {
    conn.query_row(
        "SELECT message_id, author, kind, text, at, node_id, recipient, recipient_node_id,
                receipt, event, status, choices, request_key, pr, circuit, action
         FROM mesh_room_messages
         WHERE mesh_id = ?1 AND message_id = ?2",
        params![mesh_id, message_id],
        row_message,
    )
    .optional()
}

pub fn latest_room_message_with_prefix(
    mesh_id: i64,
    prefix: &str,
) -> SqlResult<Option<RoomMessage>> {
    let conn = read_conn()?;
    conn.query_row(
        "SELECT message_id, author, kind, text, at, node_id, recipient, recipient_node_id,
                receipt, event, status, choices, request_key, pr, circuit, action
         FROM mesh_room_messages
         WHERE mesh_id = ?1 AND substr(message_id, 1, length(?2)) = ?2
         ORDER BY at DESC, id DESC
         LIMIT 1",
        params![mesh_id, prefix],
        row_message,
    )
    .optional()
}

pub fn latest_pull_request_title(mesh_id: i64, node_id: i64) -> SqlResult<Option<String>> {
    let conn = read_conn()?;
    conn.query_row(
        "SELECT json_extract(pr, '$.title') FROM mesh_room_messages
         WHERE mesh_id = ?1 AND node_id = ?2 AND pr IS NOT NULL
         ORDER BY at DESC, id DESC LIMIT 1",
        params![mesh_id, node_id],
        |row| row.get(0),
    )
    .optional()
}

pub fn meshes_with_open_pull_request_cards() -> SqlResult<Vec<i64>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(
        "SELECT DISTINCT mesh_id FROM mesh_room_messages WHERE substr(message_id, 1, 3) = 'pr/'",
    )?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    rows.collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinishedCircuitRun {
    pub run_id: i64,
    pub mesh_id: i64,
    pub name: String,
    pub state: String,
    pub updated_at: String,
    pub created_at: String,
    pub work: CircuitRunWork,
    pub last_step: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CircuitRunWork {
    pub title: Option<String>,
    pub node_id: Option<i64>,
    pub node_name: Option<String>,
}

impl CircuitRunWork {
    pub fn subject(&self) -> Option<&str> {
        self.title.as_deref().or(self.node_name.as_deref())
    }

    pub(crate) fn from_row(row: &rusqlite::Row<'_>, first: usize) -> rusqlite::Result<Self> {
        let current: Option<i64> = row.get(first + 1)?;
        let recorded: Option<String> = row.get(first + 3)?;
        Ok(Self {
            title: row.get(first)?,
            node_id: current.or_else(|| recorded.and_then(|id| id.parse().ok())),
            node_name: row.get(first + 2)?,
        })
    }
}

pub(crate) const CIRCUIT_RUN_WORK: &str = "
    CASE WHEN json_valid(r.context_json) THEN COALESCE(
        NULLIF(json_extract(r.context_json, '$.\"issue.title\"'), ''),
        NULLIF(json_extract(r.context_json, '$.\"pr.title\"'), '')) END,
    work_node.id,
    COALESCE(work_node.name, CASE WHEN json_valid(r.context_json) THEN
        NULLIF(json_extract(r.context_json, '$.\"source.name\"'), '') END),
    CASE WHEN json_valid(r.context_json) THEN
        CAST(json_extract(r.context_json, '$.\"source.agent_id\"') AS TEXT) END";

pub(crate) const CIRCUIT_RUN_WORK_NODE: &str = "
    LEFT JOIN agent_nodes work_node ON work_node.id = COALESCE(
        r.source_agent_node_id,
        CASE WHEN json_valid(r.context_json) THEN
            CAST(json_extract(r.context_json, '$.\"source.agent_id\"') AS INTEGER) END,
        (SELECT s.agent_node_id FROM autopilot_circuit_run_steps s
          WHERE s.run_id = r.id AND s.agent_node_id IS NOT NULL
          ORDER BY s.started_at DESC, s.id DESC LIMIT 1))";

pub(crate) const CIRCUIT_RUN_LAST_STEP: &str =
    "(SELECT s.node_id FROM autopilot_circuit_run_steps s
        WHERE s.run_id = r.id AND s.started_at IS NOT NULL
        ORDER BY s.started_at DESC, s.id DESC LIMIT 1)";

fn finished_circuit_runs_sql(filter: &str) -> String {
    format!(
        "SELECT r.id, r.mesh_id, c.name, r.state, r.updated_at, r.created_at,
                {CIRCUIT_RUN_LAST_STEP}, {CIRCUIT_RUN_WORK}
         FROM autopilot_circuit_runs r
         JOIN autopilot_circuits c ON c.id = r.circuit_id
         {CIRCUIT_RUN_WORK_NODE}
         WHERE r.state IN ('completed', 'failed', 'cancelled') {filter}"
    )
}

fn row_finished_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<FinishedCircuitRun> {
    Ok(FinishedCircuitRun {
        run_id: row.get(0)?,
        mesh_id: row.get(1)?,
        name: row.get(2)?,
        state: row.get(3)?,
        updated_at: row.get(4)?,
        created_at: row.get(5)?,
        last_step: row.get(6)?,
        work: CircuitRunWork::from_row(row, 7)?,
    })
}

pub fn finished_circuit_run(run_id: i64) -> SqlResult<Option<FinishedCircuitRun>> {
    let conn = read_conn()?;
    conn.query_row(
        &finished_circuit_runs_sql("AND r.id = ?1"),
        params![run_id],
        row_finished_run,
    )
    .optional()
}

pub fn recent_finished_circuit_runs(
    mesh_id: i64,
    limit: i64,
) -> SqlResult<Vec<FinishedCircuitRun>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(&finished_circuit_runs_sql(
        "AND r.mesh_id = ?1 ORDER BY r.id DESC LIMIT ?2",
    ))?;
    let rows = stmt.query_map(params![mesh_id, limit], row_finished_run)?;
    rows.collect()
}

pub(crate) fn delete_room_messages_for_mesh_inner(
    conn: &Connection,
    mesh_id: i64,
) -> SqlResult<usize> {
    conn.execute(
        "DELETE FROM mesh_room_messages WHERE mesh_id = ?1",
        params![mesh_id],
    )
}

pub(crate) fn row_message(row: &rusqlite::Row<'_>) -> rusqlite::Result<RoomMessage> {
    let kind: String = row.get(2)?;
    let event: Option<String> = row.get(9)?;
    let choices: Option<String> = row.get(11)?;
    let pr: Option<String> = row.get(13)?;
    let circuit: Option<String> = row.get(14)?;
    let action: Option<String> = row.get(15)?;
    Ok(RoomMessage {
        id: row.get(0)?,
        author: row.get(1)?,
        kind: parse_enum(2, &kind, RoomMessageKind::parse)?,
        text: row.get(3)?,
        at: row.get(4)?,
        node_id: row.get(5)?,
        recipient: row.get(6)?,
        recipient_node_id: row.get(7)?,
        receipt: row.get(8)?,
        event: event
            .as_deref()
            .map(|value| parse_enum(9, value, RoomEvent::parse))
            .transpose()?,
        status: row.get(10)?,
        choices: from_json(11, choices)?,
        request_key: row.get(12)?,
        pr: from_json(13, pr)?,
        circuit: from_json(14, circuit)?,
        action: from_json(15, action)?,
    })
}

pub(crate) fn to_json<T: serde::Serialize>(value: &Option<T>) -> rusqlite::Result<Option<String>> {
    value
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}

fn from_json<T: serde::de::DeserializeOwned>(
    index: usize,
    value: Option<String>,
) -> rusqlite::Result<Option<T>> {
    value
        .map(|text| serde_json::from_str(&text))
        .transpose()
        .map_err(|error| conversion_error(index, error))
}

pub(crate) fn parse_enum<T>(
    index: usize,
    value: &str,
    parse: impl FnOnce(&str) -> Option<T>,
) -> rusqlite::Result<T> {
    parse(value).ok_or_else(|| conversion_error(index, format!("unknown room value '{value}'")))
}

fn conversion_error(
    index: usize,
    cause: impl Into<Box<dyn Error + Send + Sync>>,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, cause.into())
}
