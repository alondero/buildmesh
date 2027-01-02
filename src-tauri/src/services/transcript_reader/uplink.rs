use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use ts_rs::TS;

use super::glance::GlanceActivity;
use super::types::{truncate, Parsed, ReadWindow, ToolCall};

pub(crate) const DEFAULT_TURNS: usize = 60;
pub(crate) const MAX_TURNS: usize = 400;
const TEXT_BYTES: usize = 32 * 1024;
const DETAIL_BYTES: usize = 3_000;

pub(crate) fn window(turns: usize) -> ReadWindow {
    ReadWindow {
        turns,
        text_bytes: TEXT_BYTES,
        tail_bytes: 1024 * 1024,
        max_tail_bytes: 16 * 1024 * 1024,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "UplinkStepKind.ts")]
pub enum UplinkStepKind {
    Command,
    Edit,
    Read,
    Search,
    Web,
    Plan,
    Agent,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "UplinkStep.ts")]
pub struct UplinkStep {
    pub tool: String,
    pub kind: UplinkStepKind,
    pub target: Option<String>,
    pub diff: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export, export_to = "UplinkEntry.ts")]
pub enum UplinkEntry {
    Prompt { key: String, text: String },
    Reply { key: String, text: String },
    Work { key: String, steps: Vec<UplinkStep> },
}

impl UplinkEntry {
    pub(crate) fn key(&self) -> &str {
        match self {
            Self::Prompt { key, .. } | Self::Reply { key, .. } | Self::Work { key, .. } => key,
        }
    }

    fn set_key(&mut self, value: String) {
        match self {
            Self::Prompt { key, .. } | Self::Reply { key, .. } | Self::Work { key, .. } => {
                *key = value;
            }
        }
    }

    fn opening(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        match self {
            Self::Prompt { text, .. } => (0, opening_text(text)).hash(&mut hasher),
            Self::Reply { text, .. } => (1, opening_text(text)).hash(&mut hasher),
            Self::Work { steps, .. } => {
                let first = steps.first();
                (
                    2,
                    first.map(|step| (&step.tool, &step.target, &step.diff, &step.detail)),
                )
                    .hash(&mut hasher);
            }
        }
        hasher.finish()
    }
}

fn opening_text(text: &str) -> String {
    text.chars().take(80).collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Projection {
    pub entries: Vec<UplinkEntry>,
    pub revision: String,
    pub has_earlier: bool,
    pub updated_at_ms: Option<i64>,
    pub mid_step: bool,
    pub malformed: bool,
}

pub(crate) fn project(
    parsed: &Parsed,
    turns_requested: usize,
    updated_at_ms: Option<i64>,
    text_follows_tools: bool,
    describe: impl Fn(&ToolCall) -> GlanceActivity,
) -> Projection {
    let mut entries: Vec<UplinkEntry> = Vec::new();
    for turn in &parsed.turns {
        let text = turn.text.trim();
        if turn.role == "user" {
            if !text.is_empty() {
                entries.push(UplinkEntry::Prompt {
                    key: String::new(),
                    text: text.to_string(),
                });
            }
            continue;
        }
        let steps: Vec<UplinkStep> = turn
            .tool_calls
            .iter()
            .map(|call| step(call, describe(call)))
            .collect();
        let reply = (!text.is_empty()).then(|| UplinkEntry::Reply {
            key: String::new(),
            text: text.to_string(),
        });
        if text_follows_tools {
            push_steps(&mut entries, steps);
            entries.extend(reply);
        } else {
            entries.extend(reply);
            push_steps(&mut entries, steps);
        }
    }
    assign_keys(&mut entries);
    let mut hasher = DefaultHasher::new();
    serde_json::to_string(&entries)
        .unwrap_or_default()
        .hash(&mut hasher);
    Projection {
        revision: format!("{:016x}", hasher.finish()),
        has_earlier: parsed.turns.len() >= turns_requested
            || !matches!(entries.first(), None | Some(UplinkEntry::Prompt { .. })),
        malformed: parsed.saw_malformed,
        mid_step: matches!(entries.last(), Some(UplinkEntry::Work { .. })),
        entries,
        updated_at_ms,
    }
}

fn push_steps(entries: &mut Vec<UplinkEntry>, mut steps: Vec<UplinkStep>) {
    if steps.is_empty() {
        return;
    }
    if let Some(UplinkEntry::Work { steps: open, .. }) = entries.last_mut() {
        open.append(&mut steps);
        return;
    }
    entries.push(UplinkEntry::Work {
        key: String::new(),
        steps,
    });
}

fn assign_keys(entries: &mut [UplinkEntry]) {
    let openings: Vec<u64> = entries.iter().map(UplinkEntry::opening).collect();
    let mut seen: HashMap<u64, usize> = HashMap::new();
    for (index, entry) in entries.iter_mut().enumerate() {
        let mut hasher = DefaultHasher::new();
        openings[index.saturating_sub(2)..=index].hash(&mut hasher);
        let hash = hasher.finish();
        let repeat = seen.entry(hash).or_default();
        entry.set_key(if *repeat == 0 {
            format!("{hash:016x}")
        } else {
            format!("{hash:016x}-{repeat}")
        });
        *repeat += 1;
    }
}

pub(crate) fn since<'a>(entries: &'a [UplinkEntry], key: &str) -> Option<&'a [UplinkEntry]> {
    let index = entries.iter().position(|entry| entry.key() == key)?;
    let repeat = format!("{key}-1");
    let ambiguous = key.contains('-') || entries.iter().any(|entry| entry.key() == repeat);
    (index >= 2 && !ambiguous).then(|| &entries[index..])
}

fn step(call: &ToolCall, described: GlanceActivity) -> UplinkStep {
    let diff = edit_diff(&call.input).map(|diff| truncate(&diff, DETAIL_BYTES));
    let detail = detail(&call.input, described.target.as_deref(), diff.is_some());
    UplinkStep {
        kind: kind(&call.name, diff.is_some()),
        tool: described.tool,
        target: described.target,
        diff,
        detail: detail.map(|detail| truncate(&detail, DETAIL_BYTES)),
    }
}

const KINDS: &[(&[&str], UplinkStepKind)] = &[
    (
        &["web", "fetch", "browser", "url", "http"],
        UplinkStepKind::Web,
    ),
    (&["todo", "plan"], UplinkStepKind::Plan),
    (
        &["task", "agent", "subagent", "delegate", "spawn"],
        UplinkStepKind::Agent,
    ),
    (
        &["grep", "glob", "search", "find", "ls", "list"],
        UplinkStepKind::Search,
    ),
    (
        &["edit", "write", "patch", "replace", "create", "delete"],
        UplinkStepKind::Edit,
    ),
    (&["read", "view", "cat", "open"], UplinkStepKind::Read),
    (
        &[
            "bash",
            "shell",
            "exec",
            "command",
            "commands",
            "terminal",
            "run",
            "powershell",
            "stdin",
        ],
        UplinkStepKind::Command,
    ),
];

fn kind(tool: &str, has_diff: bool) -> UplinkStepKind {
    if has_diff {
        return UplinkStepKind::Edit;
    }
    let words = words(tool);
    KINDS
        .iter()
        .find(|(names, _)| words.iter().any(|word| names.contains(&word.as_str())))
        .map_or(UplinkStepKind::Other, |(_, kind)| *kind)
}

fn words(tool: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut previous_lower = false;
    for c in tool.chars() {
        if !c.is_alphanumeric() || (c.is_uppercase() && previous_lower) {
            words.push(String::new());
        }
        if c.is_alphanumeric() {
            words
                .last_mut()
                .expect("words starts with one entry")
                .extend(c.to_lowercase());
        }
        previous_lower = c.is_lowercase();
    }
    words.retain(|word| !word.is_empty());
    words
}

const OLD_TEXT: &[&str] = &[
    "old_string",
    "oldString",
    "old_str",
    "oldStr",
    "old_text",
    "oldText",
];
const NEW_TEXT: &[&str] = &[
    "new_string",
    "newString",
    "new_str",
    "newStr",
    "new_text",
    "newText",
];
const WHOLE_TEXT: &[&str] = &["content", "contents", "file_text", "new_source"];
const PATCH_TEXT: &[&str] = &["patch", "diff", "input", "command", "patchText"];
const PATHS: &[&str] = &[
    "file_path",
    "filePath",
    "path",
    "absolute_path",
    "notebook_path",
    "target_file",
];

fn field<'a>(
    map: &'a serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
) -> Option<&'a str> {
    keys.iter().find_map(|key| map.get(*key)?.as_str())
}

fn edit_diff(input: &serde_json::Value) -> Option<String> {
    use serde_json::Value;
    let map = match input {
        Value::String(text) => return patch(text),
        Value::Object(map) => map,
        _ => return None,
    };
    if let Some(patch) = PATCH_TEXT
        .iter()
        .find_map(|key| patch(map.get(*key)?.as_str()?))
    {
        return Some(patch);
    }
    if let Some(Value::Array(edits)) = map.get("edits") {
        let hunks: Vec<String> = edits
            .iter()
            .filter_map(|edit| replacement(edit.as_object()?))
            .collect();
        return (!hunks.is_empty()).then(|| hunks.join("\n"));
    }
    replacement(map).or_else(|| {
        field(map, PATHS)?;
        field(map, WHOLE_TEXT).map(|text| prefixed(text, '+'))
    })
}

fn patch(text: &str) -> Option<String> {
    let trimmed = text.trim();
    ["*** Begin Patch", "diff --git ", "--- a/", "@@ "]
        .iter()
        .any(|start| trimmed.starts_with(start))
        .then(|| trimmed.to_string())
}

fn replacement(map: &serde_json::Map<String, serde_json::Value>) -> Option<String> {
    let new = field(map, NEW_TEXT)?;
    let old = field(map, OLD_TEXT).unwrap_or_default();
    Some(
        [prefixed(old, '-'), prefixed(new, '+')]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

fn prefixed(text: &str, sign: char) -> String {
    text.lines()
        .map(|line| format!("{sign}{line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn detail(input: &serde_json::Value, target: Option<&str>, has_diff: bool) -> Option<String> {
    use serde_json::Value;
    let shown = |text: &str| target == Some(text.trim());
    let lines: Vec<String> = match input {
        Value::String(text) if !has_diff && !shown(text) => vec![text.trim().to_string()],
        Value::Object(map) => map
            .iter()
            .filter(|(key, _)| !(has_diff && is_edit_field(key)))
            .filter_map(|(key, value)| {
                let text = match value {
                    Value::Null => return None,
                    Value::String(text) if text.trim().is_empty() || shown(text) => return None,
                    Value::String(text) => text.trim().to_string(),
                    other => other.to_string(),
                };
                Some(if text.contains('\n') {
                    format!("{key}:\n{text}")
                } else {
                    format!("{key}: {text}")
                })
            })
            .collect(),
        _ => Vec::new(),
    };
    (!lines.is_empty()).then(|| lines.join("\n"))
}

fn is_edit_field(key: &str) -> bool {
    key == "edits"
        || [OLD_TEXT, NEW_TEXT, WHOLE_TEXT, PATCH_TEXT]
            .iter()
            .any(|keys| keys.contains(&key))
}

#[cfg(test)]
#[path = "uplink_tests.rs"]
mod tests;
