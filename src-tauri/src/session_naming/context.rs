//! Naming consumes dialogue, never the terminal rendering of that dialogue.
use crate::models::{AgentNode, Provider};
use crate::services::transcript_reader::{self, TranscriptTail, Turn, UnavailableReason};

pub(super) fn read(node: &AgentNode) -> Result<String, UnavailableReason> {
    let provider =
        crate::circuit::strategy::provider_for_agent(node).ok_or(UnavailableReason::Unsupported)?;
    let path = crate::env::node_working_path(node).spawn_path;
    let tail = if provider == Provider::Devin {
        let session_id = node
            .cli_session_id
            .as_deref()
            .ok_or(UnavailableReason::NoSession)?;
        let store = crate::env::devin_db_path_for_host(node.env, &path)
            .filter(|path| path.is_file())
            .ok_or(UnavailableReason::NoTranscript)?;
        devin_tail(&store, session_id)?
    } else {
        let format = crate::coordinator::enrichment::native_completion_format_for(provider)
            .ok_or(UnavailableReason::Unsupported)?;
        transcript_reader::read_naming_dialogue(format, node.cli_session_id.as_deref(), &path)
    };
    if let TranscriptTail::Unavailable { reason } = tail {
        return Err(reason);
    }
    from_tail(tail).ok_or(UnavailableReason::Empty)
}

pub(super) fn devin_tail(
    path: &std::path::Path,
    session_id: &str,
) -> Result<TranscriptTail, UnavailableReason> {
    use transcript_reader::types::{truncate, MAX_TURN_TEXT};

    let request = crate::services::devin_session::first_user_request(path, session_id)
        .map_err(|_| UnavailableReason::Unreadable)?
        .ok_or(UnavailableReason::Empty)?;
    Ok(TranscriptTail::Available {
        turns: vec![Turn {
            role: "user".into(),
            text: truncate(request.trim(), MAX_TURN_TEXT),
            tool_calls: Vec::new(),
        }],
        last_assistant_message: None,
    })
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
