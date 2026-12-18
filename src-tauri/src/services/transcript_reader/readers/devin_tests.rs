use crate::services::transcript_reader::adapter::{dispatch, LocateCtx};
use crate::services::transcript_reader::{TranscriptFormat, UnavailableReason};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::PathBuf;

fn store() -> (tempfile::TempDir, PathBuf, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sessions.db");
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions (
             id TEXT PRIMARY KEY,
             working_directory TEXT NOT NULL,
             backend_type TEXT NOT NULL,
             model TEXT NOT NULL,
             agent_mode TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             last_activity_at INTEGER NOT NULL,
             title TEXT,
             main_chain_id INTEGER,
             hidden INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE message_nodes (
             row_id INTEGER PRIMARY KEY AUTOINCREMENT,
             session_id TEXT NOT NULL,
             node_id INTEGER NOT NULL,
             parent_node_id INTEGER,
             chat_message TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             metadata TEXT,
             UNIQUE(session_id, node_id)
         );",
    )
    .unwrap();
    (dir, path, conn)
}

fn session(conn: &Connection, id: &str, head: i64) {
    conn.execute(
        "INSERT INTO sessions
         (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, main_chain_id)
         VALUES (?1, 'F:/src/project', 'windsurf', 'swe-2.1', '', 100, 200, ?2)",
        rusqlite::params![id, head],
    )
    .unwrap();
}

fn message(conn: &Connection, session_id: &str, node: i64, parent: Option<i64>, value: Value) {
    conn.execute(
        "INSERT INTO message_nodes
         (session_id, node_id, parent_node_id, chat_message, created_at, metadata)
         VALUES (?1, ?2, ?3, ?4, 100, NULL)",
        rusqlite::params![session_id, node, parent, value.to_string()],
    )
    .unwrap();
}

fn user(content: &str, source: &str, is_user_input: Option<bool>) -> Value {
    json!({
        "role": "user",
        "content": content,
        "message_id": format!("user-{content}"),
        "metadata": {
            "created_at": "2026-12-02T10:00:00Z",
            "is_user_input": is_user_input,
            "telemetry": {"source": source, "operation": "unknown"}
        }
    })
}

fn assistant(content: &str, tool_calls: Vec<Value>) -> Value {
    json!({
        "role": "assistant",
        "content": content,
        "message_id": format!("assistant-{content}"),
        "thinking": "",
        "tool_calls": tool_calls,
        "metadata": {
            "created_at": "2026-12-02T10:00:01Z",
            "finish_reason": if tool_calls.is_empty() { "stop" } else { "tool_calls" }
        }
    })
}

fn exec_call(command: &str) -> Value {
    json!({
        "id": "call_exec",
        "kind": "function",
        "name": "exec",
        "index": 0,
        "arguments": {"command": command, "workdir": "F:/src/project"}
    })
}

#[test]
fn devin_reader_is_registered_and_format_is_wired() {
    assert!(
        TranscriptFormat::for_harness("devin").is_some(),
        "devin must resolve to its own transcript format"
    );
    let reader = dispatch("devin").expect("devin transcript reader is registered");
    assert_eq!(reader.id(), "devin");
}

#[test]
fn locate_uses_the_devin_sessions_store_override() {
    let reader = dispatch("devin").expect("devin transcript reader is registered");
    let dir = tempfile::tempdir().unwrap();
    let store = dir.path().join("sessions.db");
    std::fs::write(&store, "").unwrap();
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let located = crate::env::with_env_vars(
        &[
            ("DEVIN_SESSIONS_DIR", Some(dir.path().as_os_str())),
            ("CHISEL_SESSION_DB", None),
        ],
        || {
            reader.locate(LocateCtx {
                session_id: "melodic-license",
                node_path: r"F:\src\project",
            })
        },
    );
    assert_eq!(located, Some(store));
}

#[test]
fn main_chain_dialogue_skips_tool_system_branch_and_internal_rows() {
    let (_dir, path, conn) = store();
    session(&conn, "melodic-license", 7);
    message(
        &conn,
        "melodic-license",
        0,
        None,
        json!({"role":"system","content":"prefix"}),
    );
    message(
        &conn,
        "melodic-license",
        1,
        Some(0),
        user("Continue the migration", "user", Some(true)),
    );
    message(
        &conn,
        "melodic-license",
        2,
        Some(1),
        assistant("", vec![exec_call("cargo test")]),
    );
    message(
        &conn,
        "melodic-license",
        3,
        Some(2),
        json!({"role":"tool","tool_call_id":"call_exec","content":"test output"}),
    );
    message(
        &conn,
        "melodic-license",
        4,
        Some(3),
        json!({"role":"system","content":"checkpoint"}),
    );
    message(
        &conn,
        "melodic-license",
        5,
        Some(4),
        user("Conversation to summarize", "user", None),
    );
    message(
        &conn,
        "melodic-license",
        6,
        Some(5),
        user("internal subagent prompt", "subagent_task", Some(true)),
    );
    message(
        &conn,
        "melodic-license",
        7,
        Some(6),
        assistant("All tests pass", vec![]),
    );
    message(
        &conn,
        "melodic-license",
        20,
        None,
        json!({"role":"system","content":"abandoned"}),
    );
    message(
        &conn,
        "melodic-license",
        21,
        Some(20),
        user("wrong branch prompt", "user", Some(true)),
    );

    let reader = dispatch("devin").expect("devin transcript reader is registered");
    let parsed = reader.read_tail(&path, "melodic-license", 10).unwrap();
    assert!(!parsed.saw_malformed);
    assert_eq!(parsed.turns.len(), 3);
    assert_eq!(parsed.turns[0].role, "user");
    assert_eq!(parsed.turns[0].text, "Continue the migration");
    assert_eq!(parsed.turns[1].role, "assistant");
    assert_eq!(parsed.turns[1].tool_calls.len(), 1);
    assert_eq!(parsed.turns[1].tool_calls[0].name, "exec");
    assert_eq!(
        parsed.turns[1].tool_calls[0].input["command"].as_str(),
        Some("cargo test")
    );
    assert_eq!(parsed.turns[2].text, "All tests pass");
    assert_eq!(
        parsed.last_assistant_message.as_deref(),
        Some("All tests pass")
    );
    assert!(parsed
        .turns
        .iter()
        .all(|turn| !turn.text.contains("wrong branch")));
    assert!(parsed
        .turns
        .iter()
        .all(|turn| !turn.text.contains("Conversation to summarize")));
    assert!(parsed
        .turns
        .iter()
        .all(|turn| !turn.text.contains("internal subagent prompt")));
}

#[test]
fn malformed_dialogue_rows_are_shape_changes_and_a_missing_schema_is_unreadable() {
    let (_dir, path, conn) = store();
    session(&conn, "melodic-license", 0);
    message(
        &conn,
        "melodic-license",
        0,
        None,
        json!({"role":"user","metadata":{"is_user_input":true,"telemetry":{"source":"user"}}}),
    );
    let reader = dispatch("devin").expect("devin transcript reader is registered");
    assert!(
        reader
            .read_tail(&path, "melodic-license", 10)
            .unwrap()
            .saw_malformed
    );
    assert_eq!(
        reader.read_tail(&path, "missing", 10),
        Err(UnavailableReason::NoTranscript)
    );

    let dir = tempfile::tempdir().unwrap();
    let empty = dir.path().join("empty.db");
    Connection::open(&empty).unwrap();
    assert_eq!(
        reader.read_tail(&empty, "melodic-license", 10),
        Err(UnavailableReason::Unreadable)
    );
}

#[test]
fn naming_dialogue_reads_the_first_user_input_on_the_main_chain() {
    let (_dir, path, conn) = store();
    session(&conn, "current", 12);
    message(
        &conn,
        "other",
        0,
        None,
        json!({"role":"user","metadata":{"is_user_input":true},"content":"Wrong session"}),
    );
    message(
        &conn,
        "current",
        1,
        None,
        user("abandoned earlier prompt", "user", Some(true)),
    );
    message(
        &conn,
        "current",
        10,
        None,
        json!({"role":"system","content":"visible branch root"}),
    );
    message(
        &conn,
        "current",
        11,
        Some(10),
        user("Fix login redirects", "user", Some(true)),
    );
    message(
        &conn,
        "current",
        12,
        Some(11),
        user("Later request", "user", Some(true)),
    );

    let reader = dispatch("devin").expect("devin transcript reader is registered");
    let turns = reader.naming_dialogue(&path, "current").unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].role, "user");
    assert_eq!(turns[0].text, "Fix login redirects");
    assert_eq!(
        reader.naming_dialogue(&path, "missing"),
        Err(UnavailableReason::NoTranscript)
    );
}

#[test]
fn glance_reads_the_main_chain_through_the_shared_seam() {
    let (_dir, path, conn) = store();
    session(&conn, "melodic-license", 4);
    message(
        &conn,
        "melodic-license",
        0,
        None,
        json!({"role":"system","content":"prefix"}),
    );
    message(
        &conn,
        "melodic-license",
        1,
        Some(0),
        user("Ship the transcript reader", "user", Some(true)),
    );
    message(
        &conn,
        "melodic-license",
        2,
        Some(1),
        assistant("", vec![exec_call("npm run verify")]),
    );
    message(
        &conn,
        "melodic-license",
        3,
        Some(2),
        json!({"role":"tool","tool_call_id":"call_exec","content":"verify output"}),
    );
    message(
        &conn,
        "melodic-license",
        4,
        Some(3),
        assistant("Verification is green", vec![]),
    );

    let glance = crate::services::transcript_reader::read_glance_at(
        TranscriptFormat::Devin,
        &path,
        "melodic-license",
    )
    .unwrap();
    assert_eq!(
        glance.last_prompt.as_deref(),
        Some("Ship the transcript reader")
    );
    assert_eq!(
        glance.last_message.as_deref(),
        Some("Verification is green")
    );
    assert_eq!(glance.tool_calls_since_prompt, 1);
    assert_eq!(glance.activity.len(), 1);
    assert_eq!(glance.activity[0].tool, "exec");
    assert_eq!(glance.activity[0].target.as_deref(), Some("npm run verify"));
}

#[test]
fn run_record_correlates_exec_commands_and_json_result_status() {
    let (_dir, path, conn) = store();
    session(&conn, "melodic-license", 3);
    message(
        &conn,
        "melodic-license",
        0,
        None,
        user("Run verify", "user", Some(true)),
    );
    message(
        &conn,
        "melodic-license",
        1,
        Some(0),
        assistant("", vec![exec_call("npm run verify")]),
    );
    message(
        &conn,
        "melodic-license",
        2,
        Some(1),
        json!({"role":"tool","tool_call_id":"call_exec","content":"{\"ok\":true,\"stdout\":\"pass\"}"}),
    );
    message(
        &conn,
        "melodic-license",
        3,
        Some(2),
        assistant("Verification is green", vec![]),
    );
    let reader = dispatch("devin").expect("devin transcript reader is registered");
    let record = reader.run_record(&path, "melodic-license").unwrap();
    assert_eq!(record.prompts, vec!["Run verify"]);
    assert_eq!(record.commands.len(), 1);
    assert_eq!(record.commands[0].command, "npm run verify");
    assert_eq!(
        record.commands[0].kind,
        crate::services::transcript_reader::run_record::RunCommandKind::Test
    );
    assert_eq!(
        record.commands[0].status,
        crate::services::transcript_reader::run_record::RunCommandStatus::Succeeded
    );
    assert_eq!(
        record.final_message.as_deref(),
        Some("Verification is green")
    );
}

#[test]
fn the_chain_query_uses_session_node_point_lookups() {
    let (_dir, _path, conn) = store();
    let mut stmt = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {}", super::CHAIN_SQL))
        .unwrap();
    let details = stmt
        .query_map(rusqlite::params!["melodic-license", 128], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(
        details.iter().any(|detail| detail.contains("SEARCH n")
            && detail.contains("session_id=?")
            && detail.contains("node_id=?")),
        "anchor lookup must use the session/node key: {details:?}"
    );
    assert!(
        details.iter().any(|detail| detail.contains("SEARCH p")
            && detail.contains("session_id=?")
            && detail.contains("node_id=?")),
        "recursive lookup must use the session/node key: {details:?}"
    );
    assert!(
        !details
            .iter()
            .any(|detail| detail.contains("SCAN message_nodes")),
        "the message table must not be scanned: {details:?}"
    );
    assert!(
        !details.iter().any(|detail| detail.contains("message_nodes")
            && detail.contains("(session_id=?)")
            && !detail.contains("node_id=?")),
        "the final result must not rescan every session row: {details:?}"
    );
}

#[test]
fn the_chain_walk_is_bounded_to_the_recent_tail() {
    let (_dir, path, conn) = store();
    session(&conn, "melodic-license", 200);
    conn.execute(
        "INSERT INTO message_nodes
         (session_id, node_id, parent_node_id, chat_message, created_at, metadata)
         VALUES ('melodic-license', 0, NULL, 'not json', 100, NULL)",
        [],
    )
    .unwrap();
    for node in 1..200 {
        message(
            &conn,
            "melodic-license",
            node,
            Some(node - 1),
            json!({"role":"system","content":"bookkeeping"}),
        );
    }
    message(
        &conn,
        "melodic-license",
        200,
        Some(199),
        assistant("latest answer", vec![]),
    );

    let reader = dispatch("devin").expect("devin transcript reader is registered");
    let parsed = reader.read_tail(&path, "melodic-license", 10).unwrap();
    assert_eq!(parsed.turns.len(), 1);
    assert_eq!(parsed.turns[0].text, "latest answer");
    assert!(
        !parsed.saw_malformed,
        "a malformed row outside the bounded window must not poison the recent tail"
    );
}
