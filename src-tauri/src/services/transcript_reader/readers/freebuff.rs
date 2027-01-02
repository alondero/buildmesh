use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::services::transcript_reader::adapter::{LocateCtx, TranscriptAdapter};
use crate::services::transcript_reader::glance::GlanceActivity;
use crate::services::transcript_reader::types::{
    cap_tool_calls, truncate, truncate_json_strings, Parsed, ReadWindow, ToolCall, Turn,
    MAX_TOOL_STRING, MAX_TURN_TEXT,
};
use crate::services::transcript_reader::{NativeTurnCompletion, UnavailableReason};

pub(crate) struct FreebuffAdapter;

const UI_ONLY_TOOLS: &[&str] = &["suggest_followups"];

impl TranscriptAdapter for FreebuffAdapter {
    fn id(&self) -> &'static str {
        "freebuff"
    }

    fn locate(&self, ctx: LocateCtx<'_>) -> Option<PathBuf> {
        crate::agent::provider::adapters::freebuff::locate_chat_messages(
            ctx.session_id,
            ctx.node_path,
        )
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
    ) -> Result<Parsed, UnavailableReason> {
        read_document(path, keep, MAX_TURN_TEXT)
    }

    fn naming_dialogue(
        &self,
        path: &Path,
        _session_id: &str,
    ) -> Result<Vec<Turn>, UnavailableReason> {
        let text = std::fs::read_to_string(path).map_err(|_| UnavailableReason::Unreadable)?;
        let mut dialogue = Vec::new();
        crate::services::transcript_reader::types::append_naming_turns(
            &mut dialogue,
            parse_document(&text, usize::MAX, MAX_TURN_TEXT).turns,
        );
        Ok(dialogue)
    }

    fn last_assistant_message(
        &self,
        path: &Path,
        _session_id: &str,
    ) -> Result<Parsed, UnavailableReason> {
        read_document(path, 1, MAX_TURN_TEXT)
    }

    fn recent_window(
        &self,
        path: &Path,
        _session_id: &str,
        window: ReadWindow,
    ) -> Result<Parsed, UnavailableReason> {
        read_document(path, window.turns, window.text_bytes)
    }

    fn text_follows_tools(&self) -> bool {
        true
    }

    fn describe_tool_call(&self, call: &ToolCall) -> GlanceActivity {
        let described = crate::services::transcript_reader::glance::describe_tool_call(call);
        if described.target.is_some() {
            return described;
        }
        let paths = call
            .input
            .get("paths")
            .and_then(Value::as_array)
            .map(|paths| {
                paths
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .filter(|paths| !paths.is_empty());
        GlanceActivity {
            target: paths.map(|paths| {
                truncate(
                    &paths,
                    crate::services::transcript_reader::glance::GLANCE_TARGET_BYTES,
                )
            }),
            ..described
        }
    }

    fn assistant_report(
        &self,
        path: &Path,
        _session_id: &str,
    ) -> Option<crate::services::transcript_reader::AssistantReport> {
        let text = std::fs::read_to_string(path).ok()?;
        let messages = messages(&text)?;
        let (message, report) = last_assistant_report(&messages)?;
        let saved_at_ms = path
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(crate::services::transcript_reader::native_completion::epoch_ms);
        let position = message_time_ms(message)
            .into_iter()
            .chain(saved_at_ms)
            .max()
            .map(|time| time.to_string())
            .unwrap_or_else(|| messages.len().to_string());
        let preview = truncate(&report, MAX_TURN_TEXT);
        Some(crate::services::transcript_reader::AssistantReport {
            revision: crate::services::transcript_reader::file::assistant_revision(
                &position, &preview, &report,
            ),
            text: report,
        })
    }

    fn completed_turn(&self, lines: &str) -> Option<NativeTurnCompletion> {
        completed_turn(lines)
    }

    fn completed_turn_saved_at(
        &self,
        text: &str,
        saved_at_ms: i64,
    ) -> Option<NativeTurnCompletion> {
        completed_turn(text).map(|completion| NativeTurnCompletion {
            completed_at_ms: completion.completed_at_ms.max(saved_at_ms),
            ..completion
        })
    }

    fn is_whole_document(&self) -> bool {
        true
    }

    fn whole_document_report(&self, text: &str) -> Option<String> {
        assistant_report_document(text)
    }
}

fn read_document(path: &Path, keep: usize, max_text: usize) -> Result<Parsed, UnavailableReason> {
    let text = std::fs::read_to_string(path).map_err(|_| UnavailableReason::Unreadable)?;
    Ok(parse_document(&text, keep, max_text))
}

fn messages(text: &str) -> Option<Vec<Value>> {
    match serde_json::from_str::<Value>(text).ok()? {
        Value::Array(messages) => Some(messages),
        _ => None,
    }
}

fn variant(message: &Value) -> &str {
    message.get("variant").and_then(Value::as_str).unwrap_or("")
}

fn blocks(message: &Value) -> &[Value] {
    message
        .get("blocks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn block_kind(block: &Value) -> &str {
    block.get("type").and_then(Value::as_str).unwrap_or("")
}

fn visible_texts(message: &Value) -> Vec<&str> {
    let own = message
        .get("content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let from_blocks = blocks(message)
        .iter()
        .filter(|block| block_kind(block) == "text")
        .filter(|block| block.get("textType").and_then(Value::as_str) != Some("reasoning"))
        .filter_map(|block| block.get("content")?.as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty());
    own.into_iter().chain(from_blocks).collect()
}

fn tool_calls(message: &Value) -> Vec<ToolCall> {
    let mut calls: Vec<ToolCall> = blocks(message)
        .iter()
        .filter_map(|block| match block_kind(block) {
            "tool" => {
                let name = block.get("toolName")?.as_str()?;
                (!UI_ONLY_TOOLS.contains(&name)).then(|| ToolCall {
                    name: name.to_string(),
                    input: truncate_json_strings(
                        block.get("input").cloned().unwrap_or(Value::Null),
                        MAX_TOOL_STRING,
                    ),
                })
            }
            "agent" => Some(ToolCall {
                name: block
                    .get("agentType")
                    .and_then(Value::as_str)
                    .unwrap_or("agent")
                    .to_string(),
                input: truncate_json_strings(
                    serde_json::json!({
                        "prompt": block.get("initialPrompt").and_then(Value::as_str).unwrap_or("")
                    }),
                    MAX_TOOL_STRING,
                ),
            }),
            _ => None,
        })
        .collect();
    cap_tool_calls(&mut calls);
    calls
}

pub(crate) fn parse_document(text: &str, keep: usize, max_text: usize) -> Parsed {
    let Some(messages) = messages(text) else {
        return Parsed {
            turns: Vec::new(),
            last_assistant_message: None,
            saw_malformed: true,
        };
    };
    let mut malformed = false;
    let mut turns = Vec::new();
    let mut last_assistant = None;
    for message in &messages {
        if !message.is_object() {
            malformed = true;
            continue;
        }
        match variant(message) {
            "user" => {
                let texts = visible_texts(message);
                if !texts.is_empty() {
                    turns.push(Turn {
                        role: "user".into(),
                        text: truncate(&texts.join("\n\n"), max_text),
                        tool_calls: Vec::new(),
                    });
                }
            }
            "ai" | "agent" => {
                let texts = visible_texts(message);
                let tool_calls = tool_calls(message);
                if let Some(last) = texts.last() {
                    last_assistant = Some(truncate(last, max_text));
                }
                if !texts.is_empty() || !tool_calls.is_empty() {
                    turns.push(Turn {
                        role: "assistant".into(),
                        text: truncate(&texts.join("\n\n"), max_text),
                        tool_calls,
                    });
                }
            }
            _ => {}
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

fn last_assistant_report(messages: &[Value]) -> Option<(&Value, String)> {
    messages.iter().rev().find_map(|message| {
        matches!(variant(message), "ai" | "agent")
            .then(|| visible_texts(message).last().map(|text| text.to_string()))
            .flatten()
            .map(|report| (message, report))
    })
}

fn message_time_ms(message: &Value) -> Option<i64> {
    message
        .get("id")?
        .as_str()?
        .strip_prefix("ai-")?
        .split('-')
        .next()?
        .parse()
        .ok()
        .filter(|time| *time > 0)
}

pub(crate) fn assistant_report_document(text: &str) -> Option<String> {
    last_assistant_report(&messages(text)?).map(|(_, report)| report)
}

pub(crate) fn completed_turn(text: &str) -> Option<NativeTurnCompletion> {
    let messages = messages(text)?;
    let last = messages.last()?;
    if variant(last) != "ai" || last.get("isComplete").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let final_report = visible_texts(last).last().map(|text| text.to_string());
    final_report.as_ref()?;
    Some(NativeTurnCompletion {
        turn_id: last.get("id")?.as_str()?.to_string(),
        completed_at_ms: message_time_ms(last)?,
        final_report,
    })
}

#[cfg(test)]
#[path = "freebuff_tests.rs"]
mod tests;
