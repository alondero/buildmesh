//! Naming consumes dialogue, never the terminal rendering of that dialogue.
use crate::models::AgentNode;
use crate::services::transcript_reader::{self, TranscriptTail, UnavailableReason};
use std::path::Path;

pub(super) fn read(node: &AgentNode) -> Result<String, UnavailableReason> {
    let provider =
        crate::circuit::strategy::provider_for_agent(node).ok_or(UnavailableReason::Unsupported)?;
    let working = crate::env::node_working_path(node);
    let format = crate::coordinator::enrichment::native_completion_format_for(provider)
        .ok_or(UnavailableReason::Unsupported)?;
    let tail = transcript_reader::read_naming_dialogue(
        format,
        node.cli_session_id.as_deref(),
        &working.spawn_path,
    );
    if let TranscriptTail::Unavailable { reason } = tail {
        return Err(reason);
    }
    from_tail(tail, Some(Path::new(&working.host_path))).ok_or(UnavailableReason::Empty)
}

const MAX_REFERENCED_FILES: usize = 2;

static PATH_TOKEN: once_cell::sync::Lazy<regex::Regex> =
    once_cell::sync::Lazy::new(|| regex::Regex::new(r#""([^"]+)"|`([^`]+)`|(\S+)"#).unwrap());
static FILE_LIKE: once_cell::sync::Lazy<regex::Regex> =
    once_cell::sync::Lazy::new(|| regex::Regex::new(r"[/\\]|\.\w{1,8}$").unwrap());

pub(super) fn from_tail(tail: TranscriptTail, working_dir: Option<&Path>) -> Option<String> {
    let TranscriptTail::Available { turns, .. } = tail else {
        return None;
    };
    // Anchor the name in an actual request. Tool-only turns and later status
    // chatter must not displace it or become a task when no request is known.
    let start = turns
        .iter()
        .position(|turn| turn.role == "user" && !turn.text.trim().is_empty())?;
    let mut messages = Vec::new();
    let mut referenced = std::collections::HashSet::new();
    for turn in turns
        .iter()
        .skip(start)
        .filter(|turn| !turn.text.trim().is_empty())
        .take(4)
    {
        messages.push(serde_json::json!({
            "role": turn.role,
            "text": crate::secret_scrubber::SecretScrubber::scrub(&turn.text),
        }));
        if turn.role != "user" {
            continue;
        }
        for (reference, excerpt) in referenced_files(&turn.text, working_dir) {
            if referenced.len() == MAX_REFERENCED_FILES {
                break;
            }
            if referenced.insert(reference.clone()) {
                messages.push(serde_json::json!({
                    "role": "referenced_file",
                    "path": reference,
                    "text": crate::secret_scrubber::SecretScrubber::scrub(&excerpt),
                }));
            }
        }
    }
    serde_json::to_string(&messages).ok()
}

fn referenced_files<'a>(
    request: &'a str,
    working_dir: Option<&'a Path>,
) -> impl Iterator<Item = (String, String)> + 'a {
    PATH_TOKEN.captures_iter(request).filter_map(move |token| {
        let raw = token.get(1).or(token.get(2)).or(token.get(3))?.as_str();
        let reference = raw
            .trim_start_matches(['@', '(', '[', '<'])
            .trim_end_matches([',', ';', ':', '.', ')', ']', '>', '!', '?']);
        if reference.contains("://") || !FILE_LIKE.is_match(reference) {
            return None;
        }
        let path = Path::new(reference);
        let path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            working_dir?.join(path)
        };
        Some((reference.to_owned(), excerpt(&path)?))
    })
}

fn excerpt(path: &Path) -> Option<String> {
    use std::io::Read;
    use transcript_reader::types::{truncate, MAX_TURN_TEXT};
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(MAX_TURN_TEXT as u64 + 4)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if error.utf8_error().error_len().is_none() => {
            let valid = error.utf8_error().valid_up_to();
            let mut bytes = error.into_bytes();
            bytes.truncate(valid);
            String::from_utf8(bytes).ok()?
        }
        Err(_) => return None,
    };
    (!text.trim().is_empty()).then(|| truncate(&text, MAX_TURN_TEXT))
}

#[cfg(test)]
#[path = "context_tests.rs"]
mod tests;
