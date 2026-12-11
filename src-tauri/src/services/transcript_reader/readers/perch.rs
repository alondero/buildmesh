use std::path::{Path, PathBuf};

use crate::env;
use crate::services::transcript_reader::adapter::{LocateCtx, TranscriptAdapter};
use crate::services::transcript_reader::types::{
    cap_tool_calls, truncate, truncate_json_strings, Parsed, ToolCall, Turn, MAX_TOOL_STRING,
    MAX_TURN_TEXT,
};

pub(crate) struct PerchAdapter;

impl TranscriptAdapter for PerchAdapter {
    fn id(&self) -> &'static str {
        "perch"
    }

    fn locate(&self, ctx: LocateCtx<'_>) -> Option<PathBuf> {
        let root = std::env::var_os("PERCH_CLI_STATE_DIR")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                env::cli_dir_for_spawn(env::perch_dir(), ".perch", ctx.node_path)
                    .map(|home| home.join("threads"))
                    .unwrap_or_default()
            });
        (!root.as_os_str().is_empty())
            .then(|| locate_in(root.as_path(), ctx.session_id))
            .flatten()
    }

    fn parse(
        &self,
        lines: Box<dyn Iterator<Item = String> + '_>,
        keep: usize,
        max_text: usize,
    ) -> Parsed {
        parse_document(&lines.collect::<Vec<_>>().join("\n"), keep, max_text)
    }

    fn line_has_assistant_text(&self, _line: &str) -> bool {
        false
    }

    fn read_tail(
        &self,
        path: &Path,
        _session_id: &str,
        keep: usize,
    ) -> Result<Parsed, crate::services::transcript_reader::UnavailableReason> {
        read_document(path, keep, MAX_TURN_TEXT)
    }

    fn last_assistant_message(
        &self,
        path: &Path,
        _session_id: &str,
    ) -> Result<Parsed, crate::services::transcript_reader::UnavailableReason> {
        read_document(path, 1, MAX_TURN_TEXT)
    }

    fn glance_window(
        &self,
        path: &Path,
        _session_id: &str,
    ) -> Result<Parsed, crate::services::transcript_reader::UnavailableReason> {
        read_document(
            path,
            crate::services::transcript_reader::glance::GLANCE_TURNS,
            MAX_TURN_TEXT,
        )
    }

    fn assistant_report(
        &self,
        path: &Path,
        _session_id: &str,
    ) -> Option<crate::services::transcript_reader::AssistantReport> {
        let text = std::fs::read_to_string(path).ok()?;
        let document: serde_json::Value = serde_json::from_str(&text).ok()?;
        let report = last_assistant_text(&document)?;
        let position = document
            .get("updatedAt")
            .and_then(timestamp_ms)
            .map(|updated| updated.to_string())
            .unwrap_or_else(|| {
                path.metadata()
                    .map(|metadata| metadata.len().to_string())
                    .unwrap_or_else(|_| "0".into())
            });
        let preview = truncate(&report, MAX_TURN_TEXT);
        Some(crate::services::transcript_reader::AssistantReport {
            revision: crate::services::transcript_reader::file::assistant_revision(
                &position, &preview, &report,
            ),
            text: report,
        })
    }

    fn completed_turn(
        &self,
        lines: &str,
    ) -> Option<crate::services::transcript_reader::NativeTurnCompletion> {
        completed_turn(lines)
    }

    fn is_whole_document(&self) -> bool {
        true
    }

    fn whole_document_report(&self, text: &str) -> Option<String> {
        assistant_report_document(text)
    }
}

fn locate_in(threads_root: &Path, session_id: &str) -> Option<PathBuf> {
    let file_name = format!("{session_id}.json");
    let direct = threads_root.join(&file_name);
    if direct.is_file() {
        return Some(direct);
    }
    let entries = std::fs::read_dir(threads_root).ok()?;
    entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path().join(&file_name))
        .find(|path| path.is_file())
}

fn read_document(
    path: &Path,
    keep: usize,
    max_text: usize,
) -> Result<Parsed, crate::services::transcript_reader::UnavailableReason> {
    let text = std::fs::read_to_string(path)
        .map_err(|_| crate::services::transcript_reader::UnavailableReason::Unreadable)?;
    Ok(parse_document(&text, keep, max_text))
}

fn parse_wire_messages(messages: &[serde_json::Value], keep: usize, max_text: usize) -> Parsed {
    let mut malformed = false;
    let mut turns = Vec::new();
    let mut last_assistant = None;
    for message in messages {
        let Some(object) = message.as_object() else {
            malformed = true;
            continue;
        };
        let role = object
            .get("role")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        let text = object
            .get("content")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        match role {
            "user" => {
                if genuine_user_text(&text) {
                    turns.push(Turn {
                        role: "user".into(),
                        text: truncate(&text, max_text),
                        tool_calls: Vec::new(),
                    });
                }
            }
            "assistant" => {
                if !text.is_empty() {
                    last_assistant = Some(truncate(&text, max_text));
                }
                let mut tool_calls = object
                    .get("tool_calls")
                    .and_then(|value| value.as_array())
                    .map(|calls| {
                        calls
                            .iter()
                            .filter_map(|call| {
                                let function = call.get("function")?;
                                let name = function.get("name")?.as_str()?.to_string();
                                let arguments = function.get("arguments")?;
                                let input = match arguments {
                                    serde_json::Value::String(text) => serde_json::from_str(text)
                                        .unwrap_or_else(|_| {
                                            serde_json::Value::String(text.clone())
                                        }),
                                    value => value.clone(),
                                };
                                Some(ToolCall {
                                    name,
                                    input: truncate_json_strings(input, MAX_TOOL_STRING),
                                })
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                cap_tool_calls(&mut tool_calls);
                if !text.is_empty() || !tool_calls.is_empty() {
                    turns.push(Turn {
                        role: "assistant".into(),
                        text: truncate(&text, max_text),
                        tool_calls,
                    });
                }
            }
            "tool" => {}
            _ => malformed = true,
        }
    }
    let keep = keep.max(1);
    if turns.len() > keep {
        turns = turns.split_off(turns.len() - keep);
    }
    Parsed {
        turns,
        last_assistant_message: last_assistant,
        saw_malformed: malformed,
    }
}

fn genuine_user_text(text: &str) -> bool {
    !text.is_empty()
        && !text.contains("<agent-notice")
        && !text.starts_with("A background agent you started has finished.")
        && !text.starts_with("Notices arrived while this turn was running.")
        && !text.starts_with("Perch resumed this task on its own because the last turn stopped")
}

pub(crate) fn parse_document(text: &str, keep: usize, max_text: usize) -> Parsed {
    let Ok(document) = serde_json::from_str::<serde_json::Value>(text) else {
        return Parsed {
            turns: Vec::new(),
            last_assistant_message: None,
            saw_malformed: true,
        };
    };
    if let Some(wire) = document
        .pointer("/threadSession/threadWireMessages")
        .and_then(|value| value.as_array())
        .filter(|messages| !messages.is_empty())
    {
        return parse_wire_messages(wire, keep, max_text);
    }
    let Some(messages) = document
        .get("recentMessages")
        .and_then(|value| value.as_array())
    else {
        return Parsed {
            turns: Vec::new(),
            last_assistant_message: None,
            saw_malformed: true,
        };
    };
    let mut malformed = false;
    let mut turns = Vec::new();
    let mut last_assistant = None;
    for message in messages {
        let Some(object) = message.as_object() else {
            malformed = true;
            continue;
        };
        let kind = object
            .get("role")
            .or_else(|| object.get("kind"))
            .and_then(|value| value.as_str())
            .unwrap_or("");
        let role = match kind {
            "user" => "user",
            "answer" | "assistant" => "assistant",
            _ => continue,
        };
        let text = object
            .get("text")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if role == "assistant" && !text.is_empty() {
            last_assistant = Some(truncate(&text, max_text));
        }
        turns.push(Turn {
            role: role.to_string(),
            text: truncate(&text, max_text),
            tool_calls: Vec::new(),
        });
    }
    let keep = keep.max(1);
    if turns.len() > keep {
        turns = turns.split_off(turns.len() - keep);
    }
    Parsed {
        turns,
        last_assistant_message: last_assistant,
        saw_malformed: malformed,
    }
}

fn last_assistant_text(document: &serde_json::Value) -> Option<String> {
    if let Some(messages) = document
        .pointer("/threadSession/threadWireMessages")
        .and_then(|value| value.as_array())
    {
        if let Some(text) = messages
            .iter()
            .rev()
            .filter(|message| {
                message.get("role").and_then(|value| value.as_str()) == Some("assistant")
            })
            .filter_map(|message| message.get("content")?.as_str())
            .map(str::trim)
            .find(|text| !text.is_empty())
        {
            return Some(text.to_string());
        }
    }
    document
        .get("recentMessages")?
        .as_array()?
        .iter()
        .rev()
        .find(|message| {
            matches!(
                message
                    .get("role")
                    .or_else(|| message.get("kind"))
                    .and_then(|value| value.as_str()),
                Some("answer" | "assistant")
            )
        })?
        .get("text")?
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn timestamp_ms(value: &serde_json::Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        chrono::DateTime::parse_from_rfc3339(value.as_str()?)
            .ok()
            .map(|time| time.timestamp_millis())
    })
}

pub(crate) fn assistant_report_document(text: &str) -> Option<String> {
    last_assistant_text(&serde_json::from_str::<serde_json::Value>(text).ok()?)
}

pub(crate) fn completed_turn(
    text: &str,
) -> Option<crate::services::transcript_reader::NativeTurnCompletion> {
    let document: serde_json::Value = serde_json::from_str(text).ok()?;
    if document
        .get("inFlightTurn")
        .is_some_and(|value| !value.is_null())
    {
        return None;
    }
    let final_report = last_assistant_text(&document);
    final_report.as_ref()?;
    let completed_at_ms = timestamp_ms(document.get("updatedAt")?)?;
    let thread_id = document
        .get("threadId")
        .and_then(|value| value.as_str())
        .unwrap_or("perch-thread");
    Some(crate::services::transcript_reader::NativeTurnCompletion {
        turn_id: format!("{thread_id}:{completed_at_ms}"),
        completed_at_ms,
        final_report,
    })
}

#[cfg(test)]
#[path = "perch_tests.rs"]
mod tests;
