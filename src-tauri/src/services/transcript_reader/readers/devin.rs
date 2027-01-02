use super::super::{
    adapter::{LocateCtx, TranscriptAdapter},
    run_record::{
        decoded_arguments, finish_builder, outcome_from_text, result_text, RunRecordBuilder,
        TranscriptRunRecord,
    },
    types::{
        cap_tool_calls, push_bounded, truncate, truncate_json_strings, Parsed, ReadWindow,
        ToolCall, Turn, UnavailableReason, MAX_TOOL_STRING, MAX_TURN_TEXT,
    },
};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};

pub(crate) struct DevinAdapter;

impl TranscriptAdapter for DevinAdapter {
    fn id(&self) -> &'static str {
        "devin"
    }

    fn locate(&self, ctx: LocateCtx<'_>) -> Option<PathBuf> {
        let env_type = crate::env::runtime_for_spawn_path(ctx.node_path);
        crate::env::devin_db_path_for_host(env_type, ctx.node_path)
    }

    fn parse(
        &self,
        _lines: Box<dyn Iterator<Item = String> + '_>,
        _keep: usize,
        _max_text: usize,
    ) -> Parsed {
        parse_messages(&[], 1, MAX_TURN_TEXT)
    }

    fn line_has_assistant_text(&self, _line: &str) -> bool {
        false
    }

    fn read_tail(
        &self,
        path: &Path,
        session_id: &str,
        keep: usize,
    ) -> Result<Parsed, UnavailableReason> {
        read_messages(path, session_id, keep, MAX_TURN_TEXT)
    }

    fn run_record(
        &self,
        path: &Path,
        session_id: &str,
    ) -> Result<TranscriptRunRecord, UnavailableReason> {
        let rows = match read_chain(
            path,
            session_id,
            chain_depth(super::super::run_record::RUN_RECORD_TURNS),
        ) {
            Ok(ChainRows::MissingSession) => return Err(UnavailableReason::NoTranscript),
            Ok(ChainRows::Rows(rows)) => rows,
            Err(_) => return Err(UnavailableReason::Unreadable),
        };
        let mut builder = RunRecordBuilder::new();
        let mut saw_malformed = false;
        for raw in rows {
            let Ok(message) = serde_json::from_str::<Value>(&raw) else {
                saw_malformed = true;
                continue;
            };
            let Some(role) = message.get("role").and_then(Value::as_str) else {
                saw_malformed = true;
                continue;
            };
            match role {
                "system" => {}
                "user" => {
                    if !visible_user(&message) {
                        continue;
                    }
                    if let Some(text) = message.get("content").and_then(Value::as_str) {
                        builder.prompt(text);
                    } else {
                        saw_malformed = true;
                    }
                }
                "assistant" => {
                    let Some(content) = message.get("content").and_then(Value::as_str) else {
                        saw_malformed = true;
                        continue;
                    };
                    builder.assistant_text(content);
                    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                        for call in calls {
                            let id = call.get("id").and_then(Value::as_str);
                            let Some(name) = call.get("name").and_then(Value::as_str) else {
                                saw_malformed = true;
                                continue;
                            };
                            let input = decoded_arguments(call.get("arguments"));
                            builder.tool_call(id, name, &input);
                        }
                    }
                }
                "tool" => {
                    let Some(call_id) = message.get("tool_call_id").and_then(Value::as_str) else {
                        continue;
                    };
                    let text = result_text(message.get("content"));
                    let is_error = message
                        .get("is_error")
                        .or_else(|| message.get("isError"))
                        .and_then(Value::as_bool);
                    builder.tool_result(call_id, outcome_from_text(&text, is_error));
                }
                _ => saw_malformed = true,
            }
        }
        finish_builder(builder, saw_malformed)
    }

    fn last_assistant_message(
        &self,
        path: &Path,
        session_id: &str,
    ) -> Result<Parsed, UnavailableReason> {
        self.read_tail(path, session_id, 1)
    }

    fn naming_dialogue(
        &self,
        path: &Path,
        session_id: &str,
    ) -> Result<Vec<Turn>, UnavailableReason> {
        let rows = match read_chain(path, session_id, NAMING_CHAIN_DEPTH) {
            Ok(ChainRows::MissingSession) => return Err(UnavailableReason::NoTranscript),
            Ok(ChainRows::Rows(rows)) => rows,
            Err(_) => return Err(UnavailableReason::Unreadable),
        };
        for raw in rows {
            let Ok(message) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            if message.get("role").and_then(Value::as_str) != Some("user")
                || !visible_user(&message)
            {
                continue;
            }
            let Some(text) = message.get("content").and_then(Value::as_str) else {
                continue;
            };
            if text.trim().is_empty() {
                continue;
            }
            return Ok(vec![Turn {
                role: "user".into(),
                text: truncate(text.trim(), MAX_TURN_TEXT),
                tool_calls: Vec::new(),
            }]);
        }
        Ok(Vec::new())
    }

    fn recent_window(
        &self,
        path: &Path,
        session_id: &str,
        window: ReadWindow,
    ) -> Result<Parsed, UnavailableReason> {
        read_messages(path, session_id, window.turns, window.text_bytes)
    }

    fn assistant_report(
        &self,
        path: &Path,
        session_id: &str,
    ) -> Option<super::super::AssistantReport> {
        let snapshot = super::super::report_snapshot::read_devin(path, session_id).ok()?;
        Some(super::super::AssistantReport {
            text: snapshot.text,
            revision: snapshot.revision,
        })
    }
}

enum ChainRows {
    MissingSession,
    Rows(Vec<String>),
}

const NAMING_CHAIN_DEPTH: i64 = 16_384;

const CHAIN_SQL: &str = "WITH RECURSIVE chain(node_id, parent_node_id, chat_message, depth) AS (
    SELECT n.node_id, n.parent_node_id, n.chat_message, 0
    FROM sessions s
    JOIN message_nodes n ON n.session_id = s.id AND n.node_id = s.main_chain_id
    WHERE s.id = ?1
    UNION ALL
    SELECT p.node_id, p.parent_node_id, p.chat_message, c.depth + 1
    FROM chain c
    JOIN message_nodes p ON p.session_id = ?1 AND p.node_id = c.parent_node_id
    WHERE c.parent_node_id IS NOT NULL AND c.depth < ?2
)
SELECT chat_message FROM chain ORDER BY depth DESC";

fn read_messages(
    path: &Path,
    session_id: &str,
    keep: usize,
    max_text: usize,
) -> Result<Parsed, UnavailableReason> {
    let rows = match read_chain(path, session_id, chain_depth(keep)) {
        Ok(ChainRows::MissingSession) => return Err(UnavailableReason::NoTranscript),
        Ok(ChainRows::Rows(rows)) => rows,
        Err(_) => return Err(UnavailableReason::Unreadable),
    };
    Ok(parse_messages(&rows, keep, max_text))
}

fn chain_depth(keep: usize) -> i64 {
    keep.saturating_mul(4).saturating_add(32).clamp(128, 2_048) as i64
}

fn read_chain(path: &Path, session_id: &str, max_depth: i64) -> Result<ChainRows, rusqlite::Error> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(std::time::Duration::from_millis(100))?;
    let session_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        [session_id],
        |row| row.get(0),
    )?;
    if !session_exists {
        return Ok(ChainRows::MissingSession);
    }
    let mut stmt = conn.prepare(CHAIN_SQL)?;
    let rows = stmt
        .query_map(rusqlite::params![session_id, max_depth], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ChainRows::Rows(rows))
}

fn visible_user(message: &Value) -> bool {
    let is_user_input = message
        .pointer("/metadata/is_user_input")
        .and_then(Value::as_bool)
        == Some(true);
    let user_source = message
        .pointer("/metadata/telemetry/source")
        .and_then(Value::as_str)
        .is_none_or(|source| source == "user");
    is_user_input && user_source
}

fn parse_messages(rows: &[String], keep: usize, max_text: usize) -> Parsed {
    let keep = keep.max(1);
    let mut turns: VecDeque<Turn> = VecDeque::new();
    let mut last_assistant_message = None;
    let mut saw_malformed = false;

    for raw in rows {
        let Ok(message) = serde_json::from_str::<Value>(raw) else {
            saw_malformed = true;
            continue;
        };
        let Some(role) = message.get("role").and_then(Value::as_str) else {
            saw_malformed = true;
            continue;
        };
        match role {
            "system" | "tool" => continue,
            "user" => {
                if !visible_user(&message) {
                    continue;
                }
                let Some(content) = message.get("content").and_then(Value::as_str) else {
                    saw_malformed = true;
                    continue;
                };
                if content.trim().is_empty() {
                    continue;
                }
                push_bounded(
                    &mut turns,
                    Turn {
                        role: "user".into(),
                        text: truncate(content, max_text),
                        tool_calls: Vec::new(),
                    },
                    keep,
                );
            }
            "assistant" => {
                let Some(content) = message.get("content").and_then(Value::as_str) else {
                    saw_malformed = true;
                    continue;
                };
                let mut tool_calls = Vec::new();
                if let Some(calls) = message.get("tool_calls") {
                    let Some(calls) = calls.as_array() else {
                        saw_malformed = true;
                        continue;
                    };
                    for call in calls {
                        let Some(name) = call.get("name").and_then(Value::as_str) else {
                            saw_malformed = true;
                            continue;
                        };
                        let input = call.get("arguments").cloned().unwrap_or(Value::Null);
                        tool_calls.push(ToolCall {
                            name: name.into(),
                            input: truncate_json_strings(input, MAX_TOOL_STRING),
                        });
                    }
                }
                cap_tool_calls(&mut tool_calls);
                if content.trim().is_empty() && tool_calls.is_empty() {
                    continue;
                }
                let turn = Turn {
                    role: "assistant".into(),
                    text: truncate(content, max_text),
                    tool_calls,
                };
                if !turn.text.trim().is_empty() {
                    last_assistant_message = Some(turn.text.clone());
                }
                push_bounded(&mut turns, turn, keep);
            }
            _ => saw_malformed = true,
        }
    }

    Parsed {
        turns: turns.into(),
        last_assistant_message,
        saw_malformed,
    }
}

#[cfg(test)]
#[path = "devin_tests.rs"]
mod tests;
