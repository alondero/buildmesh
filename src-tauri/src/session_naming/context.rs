//! Naming consumes dialogue, never the terminal rendering of that dialogue.
use crate::models::AgentNode;
use crate::services::transcript_reader::{self, TranscriptTail, UnavailableReason};

pub(super) fn read(node: &AgentNode) -> Result<String, UnavailableReason> {
    let provider =
        crate::circuit::strategy::provider_for_agent(node).ok_or(UnavailableReason::Unsupported)?;
    let path = crate::env::node_working_path(node).spawn_path;
    let format = crate::coordinator::enrichment::native_completion_format_for(provider)
        .ok_or(UnavailableReason::Unsupported)?;
    let tail =
        transcript_reader::read_naming_dialogue(format, node.cli_session_id.as_deref(), &path);
    if let TranscriptTail::Unavailable { reason } = tail {
        return Err(reason);
    }
    from_tail(tail).ok_or(UnavailableReason::Empty)
}

pub(super) fn from_tail(tail: TranscriptTail) -> Option<String> {
    let TranscriptTail::Available { turns, .. } = tail else {
        return None;
    };
    // Anchor the name in an actual request. Tool-only turns and later status
    // chatter must not displace it or become a task when no request is known.
    let start = turns
        .iter()
        .position(|turn| turn.role == "user" && !turn.text.trim().is_empty())?;
    let mut messages = Vec::new();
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
    }
    serde_json::to_string(&messages).ok()
}

#[cfg(test)]
#[path = "context_tests.rs"]
mod tests;
