use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};

use crate::models::{RelayCategory, RelayMessage, RoomEvent, RoomMessage};

use super::mesh_room::{
    from_json, parse_enum, row_message, to_json, CircuitRunWork, CIRCUIT_RUN_LAST_STEP,
    CIRCUIT_RUN_WORK, CIRCUIT_RUN_WORK_NODE,
};
use super::{read_conn, write_conn, SqlResult};

#[cfg(test)]
#[path = "relay_tests.rs"]
mod tests;

pub const RELAY_RETENTION: usize = 5000;

pub const RELAY_PROGRESS_RETENTION: usize = 2000;

pub const RELAY_PAGE_DEFAULT: usize = 500;

pub const RELAY_SCOPE: &str = "relay";

pub(crate) const RELAY_DDL: &str = "
    CREATE TABLE IF NOT EXISTS relay_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        mesh_id INTEGER,
        source_message_id TEXT,
        resolved_at INTEGER,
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
        issue TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_relay_messages_at
        ON relay_messages(at, id);
    CREATE INDEX IF NOT EXISTS idx_relay_messages_open
        ON relay_messages(category, node_id) WHERE resolved_at IS NULL;
    CREATE TABLE IF NOT EXISTS relay_read_cursors (
        scope TEXT PRIMARY KEY,
        read_at INTEGER NOT NULL
    );
";

const COLUMNS: &str = "message_id, author, kind, text, at, node_id, recipient, recipient_node_id,
    receipt, event, status, choices, request_key, pr, circuit, action,
    id, category, mesh_id, source_message_id, resolved_at, issue";

pub fn mesh_scope(mesh_id: i64) -> String {
    format!("mesh/{mesh_id}")
}

fn row_relay(row: &rusqlite::Row<'_>) -> rusqlite::Result<RelayMessage> {
    let category: String = row.get(17)?;
    Ok(RelayMessage {
        message: row_message(row)?,
        seq: row.get(16)?,
        category: parse_enum(17, &category, RelayCategory::parse)?,
        mesh_id: row.get(18)?,
        source_message_id: row.get(19)?,
        resolved_at: row.get(20)?,
        issue: from_json(21, row.get(21)?)?,
    })
}

fn insert_inner(conn: &Connection, entry: &RelayMessage) -> SqlResult<i64> {
    let message = &entry.message;
    conn.execute(
        "INSERT INTO relay_messages (
            message_id, category, mesh_id, source_message_id, resolved_at,
            author, kind, text, at, node_id, recipient, recipient_node_id, receipt,
            event, status, choices, request_key, pr, circuit, action, issue
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
        params![
            message.id,
            entry.category.as_str(),
            entry.mesh_id,
            entry.source_message_id,
            entry.resolved_at,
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
            to_json(&entry.issue)?,
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn record_relay_message(
    entry: &RelayMessage,
    replace: bool,
) -> SqlResult<Option<RelayMessage>> {
    let db = write_conn();
    record_relay_message_inner(&db, entry, replace)
}

pub(crate) fn record_relay_message_inner(
    conn: &Connection,
    entry: &RelayMessage,
    replace: bool,
) -> SqlResult<Option<RelayMessage>> {
    let tx = conn.unchecked_transaction()?;
    let known = relay_message_inner(&tx, &entry.message.id)?;
    if let Some(known) = &known {
        let unchanged = known.message == entry.message
            && known.category == entry.category
            && known.resolved_at == entry.resolved_at
            && known.issue == entry.issue;
        if !replace || unchanged {
            tx.commit()?;
            return Ok(None);
        }
        tx.execute(
            "DELETE FROM relay_messages WHERE message_id = ?1",
            params![entry.message.id],
        )?;
    }
    let seq = insert_inner(&tx, entry)?;
    let progress = entry.category == RelayCategory::Progress;
    let keep = if progress {
        RELAY_PROGRESS_RETENTION
    } else {
        RELAY_RETENTION
    };
    tx.execute(
        "DELETE FROM relay_messages
         WHERE (category = 'progress') = ?1 AND id NOT IN (
             SELECT id FROM relay_messages
             WHERE (category = 'progress') = ?1 ORDER BY id DESC LIMIT ?2
         )",
        params![progress, keep as i64],
    )?;
    tx.commit()?;
    Ok(Some(RelayMessage {
        seq,
        ..entry.clone()
    }))
}

pub fn relay_message(message_id: &str) -> SqlResult<Option<RelayMessage>> {
    let conn = read_conn()?;
    relay_message_inner(&conn, message_id)
}

pub(crate) fn relay_message_inner(
    conn: &Connection,
    message_id: &str,
) -> SqlResult<Option<RelayMessage>> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM relay_messages WHERE message_id = ?1"),
        params![message_id],
        row_relay,
    )
    .optional()
}

pub fn list_relay_messages(after_seq: i64, limit: usize) -> SqlResult<(Vec<RelayMessage>, i64)> {
    let conn = read_conn()?;
    list_relay_messages_inner(&conn, after_seq, limit)
}

pub(crate) fn list_relay_messages_inner(
    conn: &Connection,
    after_seq: i64,
    limit: usize,
) -> SqlResult<(Vec<RelayMessage>, i64)> {
    let latest: i64 = conn.query_row(
        "SELECT COALESCE(MAX(id), 0) FROM relay_messages",
        [],
        |row| row.get(0),
    )?;
    let messages = if after_seq > 0 {
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM relay_messages WHERE id > ?1 ORDER BY id ASC"
        ))?;
        let rows = stmt.query_map(params![after_seq], row_relay)?;
        rows.collect::<SqlResult<Vec<_>>>()?
    } else {
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM relay_messages
             WHERE id IN (SELECT id FROM relay_messages WHERE category = 'progress'
                           ORDER BY at DESC, id DESC LIMIT ?1)
                OR id IN (SELECT id FROM relay_messages WHERE category != 'progress'
                           ORDER BY at DESC, id DESC LIMIT ?1)
             ORDER BY at ASC, id ASC"
        ))?;
        let rows = stmt.query_map(params![limit.max(1) as i64], row_relay)?;
        rows.collect::<SqlResult<Vec<_>>>()?
    };
    Ok((messages, latest))
}

pub fn open_relay_messages() -> SqlResult<Vec<RelayMessage>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM relay_messages
         WHERE resolved_at IS NULL AND category IN ('needs_you', 'blocked')
         ORDER BY at ASC, id ASC"
    ))?;
    let rows = stmt.query_map([], row_relay)?;
    rows.collect()
}

pub fn recent_relay_milestones(limit: usize) -> SqlResult<Vec<RelayMessage>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM relay_messages
         WHERE category IN ('needs_you', 'blocked', 'failed', 'pr_merged', 'circuit_outcome', 'check_in')
         ORDER BY at DESC, id DESC LIMIT ?1"
    ))?;
    let rows = stmt.query_map(params![limit as i64], row_relay)?;
    let mut newest = rows.collect::<SqlResult<Vec<_>>>()?;
    newest.reverse();
    Ok(newest)
}

pub(crate) fn delete_relay_messages_for_mesh_inner(
    conn: &Connection,
    mesh_id: i64,
) -> SqlResult<usize> {
    conn.execute(
        "DELETE FROM relay_read_cursors WHERE scope = ?1",
        params![mesh_scope(mesh_id)],
    )?;
    conn.execute(
        "DELETE FROM relay_messages WHERE mesh_id = ?1",
        params![mesh_id],
    )
}

pub fn advance_read_cursor(scope: &str, read_at: i64) -> SqlResult<Option<i64>> {
    let db = write_conn();
    advance_read_cursor_inner(&db, scope, read_at)
}

pub(crate) fn advance_read_cursor_inner(
    conn: &Connection,
    scope: &str,
    read_at: i64,
) -> SqlResult<Option<i64>> {
    let changed = conn.execute(
        "INSERT INTO relay_read_cursors (scope, read_at) VALUES (?1, ?2)
         ON CONFLICT(scope) DO UPDATE SET read_at = excluded.read_at
         WHERE excluded.read_at > relay_read_cursors.read_at",
        params![scope, read_at],
    )?;
    Ok((changed > 0).then_some(read_at))
}

pub fn relay_unread_count() -> SqlResult<u32> {
    let conn = read_conn()?;
    conn.query_row(
        "SELECT COUNT(*) FROM relay_messages m
         JOIN relay_read_cursors c ON c.scope = 'relay'
         WHERE m.at > c.read_at
           AND m.category IN ('needs_you', 'blocked', 'failed', 'pr_merged', 'circuit_outcome', 'check_in', 'reply')",
        [],
        |row| row.get(0),
    )
}

pub fn channel_unread_counts() -> SqlResult<Vec<(i64, u32, i64)>> {
    let conn = read_conn()?;
    channel_unread_counts_inner(&conn)
}

pub(crate) fn channel_unread_counts_inner(conn: &Connection) -> SqlResult<Vec<(i64, u32, i64)>> {
    let mut stmt = conn.prepare(
        "SELECT CAST(substr(c.scope, 6) AS INTEGER) AS mesh, c.read_at,
                (SELECT COUNT(*) FROM mesh_room_messages m
                  WHERE m.mesh_id = CAST(substr(c.scope, 6) AS INTEGER)
                    AND m.at > c.read_at
                    AND m.kind != 'user'
                    AND COALESCE(m.event, '') != 'status'
                    AND NOT (m.event IS NULL
                             AND substr(m.message_id, 1, 7) = 'status/'
                             AND m.message_id NOT LIKE '%/awaiting_input'))
         FROM relay_read_cursors c
         WHERE substr(c.scope, 1, 5) = 'mesh/'
         ORDER BY mesh ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, u32>(2)?,
            row.get::<_, i64>(1)?,
        ))
    })?;
    rows.collect()
}

pub fn list_room_messages_after(mesh_id: i64, after: i64) -> SqlResult<(Vec<RoomMessage>, i64)> {
    let conn = read_conn()?;
    let cursor: i64 = conn.query_row(
        "SELECT COALESCE(MAX(id), 0) FROM mesh_room_messages WHERE mesh_id = ?1",
        params![mesh_id],
        |row| row.get(0),
    )?;
    let mut stmt = conn.prepare(
        "SELECT message_id, author, kind, text, at, node_id, recipient, recipient_node_id,
                receipt, event, status, choices, request_key, pr, circuit, action
         FROM mesh_room_messages
         WHERE mesh_id = ?1 AND id > ?2
         ORDER BY at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![mesh_id, after], row_message)?;
    Ok((rows.collect::<SqlResult<Vec<_>>>()?, cursor))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CircuitRunState {
    pub run_id: i64,
    pub mesh_id: i64,
    pub name: String,
    pub state: String,
    pub updated_at: String,
    pub work: CircuitRunWork,
}

fn circuit_run_state_sql(filter: &str) -> String {
    format!(
        "SELECT r.id, r.mesh_id, c.name, r.state, r.updated_at, {CIRCUIT_RUN_WORK}
         FROM autopilot_circuit_runs r
         JOIN autopilot_circuits c ON c.id = r.circuit_id
         {CIRCUIT_RUN_WORK_NODE}
         WHERE {filter}"
    )
}

fn row_run_state(row: &rusqlite::Row<'_>) -> rusqlite::Result<CircuitRunState> {
    Ok(CircuitRunState {
        run_id: row.get(0)?,
        mesh_id: row.get(1)?,
        name: row.get(2)?,
        state: row.get(3)?,
        updated_at: row.get(4)?,
        work: CircuitRunWork::from_row(row, 5)?,
    })
}

pub fn circuit_run_state(run_id: i64) -> SqlResult<Option<CircuitRunState>> {
    let conn = read_conn()?;
    conn.query_row(
        &circuit_run_state_sql("r.id = ?1"),
        params![run_id],
        row_run_state,
    )
    .optional()
}

pub fn paused_circuit_runs() -> SqlResult<Vec<CircuitRunState>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(&circuit_run_state_sql(
        "r.state = 'paused' ORDER BY r.id ASC",
    ))?;
    let rows = stmt.query_map([], row_run_state)?;
    rows.collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveCircuitRun {
    pub run_id: i64,
    pub mesh_id: i64,
    pub name: String,
    pub state: String,
    pub created_at: String,
    pub work: CircuitRunWork,
    pub last_step: Option<String>,
}

pub fn live_circuit_runs() -> SqlResult<Vec<LiveCircuitRun>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(&format!(
        "SELECT r.id, r.mesh_id, c.name, r.state, r.created_at,
                {CIRCUIT_RUN_LAST_STEP}, {CIRCUIT_RUN_WORK}
         FROM autopilot_circuit_runs r
         JOIN autopilot_circuits c ON c.id = r.circuit_id
         {CIRCUIT_RUN_WORK_NODE}
         WHERE r.state IN ('pending', 'running', 'paused')
         ORDER BY r.id ASC"
    ))?;
    let rows = stmt.query_map([], |row| {
        Ok(LiveCircuitRun {
            run_id: row.get(0)?,
            mesh_id: row.get(1)?,
            name: row.get(2)?,
            state: row.get(3)?,
            created_at: row.get(4)?,
            last_step: row.get(5)?,
            work: CircuitRunWork::from_row(row, 6)?,
        })
    })?;
    rows.collect()
}

pub fn meshes_with_live_circuit_runs() -> SqlResult<Vec<i64>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(
        "SELECT DISTINCT mesh_id FROM autopilot_circuit_runs
         WHERE state IN ('pending', 'running', 'paused')",
    )?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    rows.collect()
}

pub fn live_circuit_run_nodes() -> SqlResult<Vec<i64>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(
        "SELECT source_agent_node_id FROM autopilot_circuit_runs
          WHERE state IN ('pending', 'running', 'paused') AND source_agent_node_id IS NOT NULL
         UNION
         SELECT s.agent_node_id FROM autopilot_circuit_run_steps s
           JOIN autopilot_circuit_runs r ON r.id = s.run_id
          WHERE r.state IN ('pending', 'running', 'paused') AND s.agent_node_id IS NOT NULL",
    )?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    rows.collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastWord {
    pub message_id: String,
    pub text: String,
    pub at: i64,
}

pub fn last_words(nodes: &[(i64, i64)]) -> SqlResult<HashMap<i64, LastWord>> {
    let conn = read_conn()?;
    let mut stmt = conn.prepare(
        "SELECT message_id, text, at FROM mesh_room_messages
         WHERE mesh_id = ?1 AND message_id >= ?2 AND message_id < ?3
         ORDER BY +at DESC, id DESC LIMIT 1",
    )?;
    let mut words = HashMap::new();
    for (mesh_id, node_id) in nodes {
        let word = stmt
            .query_row(
                params![
                    mesh_id,
                    format!("transcript/{node_id}/"),
                    format!("transcript/{node_id}0")
                ],
                |row| {
                    Ok(LastWord {
                        message_id: row.get(0)?,
                        text: row.get(1)?,
                        at: row.get(2)?,
                    })
                },
            )
            .optional()?;
        if let Some(word) = word {
            words.insert(*node_id, word);
        }
    }
    Ok(words)
}
