use super::glance_read_tests::wired_fixtures;
use super::uplink::UplinkEntry;
use super::*;

fn untouched(_: &mut Turn) {}

#[test]
fn every_wired_file_reader_serves_an_uplink_from_its_fixture() {
    for (format, path) in wired_fixtures() {
        let projection = read_uplink_at(format, &path, "session", 60, untouched)
            .unwrap_or_else(|reason| panic!("{format:?} uplink degraded: {reason:?}"));
        let says = projection
            .entries
            .iter()
            .any(|entry| matches!(entry, UplinkEntry::Reply { .. }));
        let asked = projection
            .entries
            .iter()
            .any(|entry| matches!(entry, UplinkEntry::Prompt { .. }));
        let recorded =
            asked || matches!(format, TranscriptFormat::Cursor | TranscriptFormat::Mcode);
        assert!(says && recorded, "{format:?}: {:?}", projection.entries);
        assert!(projection.updated_at_ms.is_some(), "{format:?}");
        let keys: std::collections::HashSet<_> =
            projection.entries.iter().map(UplinkEntry::key).collect();
        assert_eq!(keys.len(), projection.entries.len(), "{format:?}");
    }
}

#[test]
fn every_projected_harness_has_a_reader_and_no_other_does() {
    use crate::agent::capabilities::StructuredChat;
    use crate::agent::provider::BUILTIN_HARNESS_IDS;

    let mut tiers = std::collections::BTreeMap::new();
    for id in BUILTIN_HARNESS_IDS {
        let adapter = crate::preferences::resolve_harness_provider(id).adapter();
        let descriptor = adapter.descriptor();
        let readable = descriptor.produces_readable_transcript
            && TranscriptFormat::for_harness(adapter.id()).is_some();
        let expected = if readable {
            StructuredChat::Projected
        } else {
            StructuredChat::None
        };
        assert_eq!(descriptor.structured_chat, expected, "{id}");
        tiers.insert(adapter.id(), readable);
    }
    let projected = tiers.values().filter(|readable| **readable).count();
    assert_eq!((tiers.len(), projected), (17, 13));
}

fn claude_line(role: &str, content: serde_json::Value, id: usize) -> String {
    let message = serde_json::json!({"id": format!("m{id}"), "role": role, "content": content});
    format!(
        "{}\n",
        serde_json::json!({"type": role, "message": message})
    )
}

#[test]
fn a_long_session_widens_its_window_until_it_has_the_turns_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let padding = "x".repeat(400 * 1024);
    let body: String = (0..12)
        .map(|n| {
            claude_line("user", serde_json::json!(format!("task {n}")), n)
                + &claude_line(
                    "user",
                    serde_json::json!([{"type": "tool_result", "tool_use_id": "t", "content": padding}]),
                    n,
                )
        })
        .collect();
    std::fs::write(&path, body).unwrap();
    let read = |turns| read_uplink_at(TranscriptFormat::ClaudeCode, &path, "s", turns, untouched);
    let some = read(8).unwrap();
    assert_eq!(some.entries.len(), 8);
    assert!(some.has_earlier);
    let all = read(60).unwrap();
    assert_eq!(all.entries.len(), 12);
    assert!(!all.has_earlier);
}

#[test]
fn a_turn_past_its_step_limit_keeps_moving() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rollout.jsonl");
    let read = |calls: usize| {
        let body: String = (0..calls)
            .map(|n| {
                let call = serde_json::json!({"type": "function_call", "name": "shell",
                    "call_id": format!("c{n}"), "arguments": format!("{{\"command\":\"step {n}\"}}")});
                format!(
                    "{}\n",
                    serde_json::json!({"type": "response_item", "payload": call})
                )
            })
            .collect();
        std::fs::write(&path, body).unwrap();
        read_uplink_at(TranscriptFormat::Codex, &path, "s", 60, untouched).unwrap()
    };
    let limit = types::MAX_TURN_TOOL_CALLS;
    let (full, longer) = (read(limit + 5), read(limit + 6));
    assert_ne!(full.revision, longer.revision);
    assert_eq!(full.entries[0].key(), longer.entries[0].key());
    let Some(UplinkEntry::Work { steps, .. }) = longer.entries.last() else {
        panic!("{:?}", longer.entries);
    };
    assert_eq!(steps.len(), limit);
    let newest = format!("step {}", limit + 5);
    assert_eq!(steps.last().unwrap().target.as_deref(), Some(&*newest));
}

#[test]
fn a_turn_is_scrubbed_before_it_is_shaped() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    std::fs::write(
        &path,
        claude_line(
            "assistant",
            serde_json::json!([{"type": "tool_use", "id": "t", "name": "Bash",
                "input": {"command": "deploy hunter2"}}]),
            1,
        ),
    )
    .unwrap();
    let projection = read_uplink_at(TranscriptFormat::ClaudeCode, &path, "s", 5, |turn| {
        for call in &mut turn.tool_calls {
            call.input = serde_json::json!({"command": "deploy ***"});
        }
    })
    .unwrap();
    assert!(!format!("{projection:?}").contains("hunter2"));
}

#[test]
fn a_store_that_no_longer_reads_says_so() {
    let broken = test_support::fixture("claude_code", "claude_code_transcript_shape_changed.jsonl");
    assert_eq!(
        read_uplink_at(TranscriptFormat::ClaudeCode, &broken, "s", 60, untouched),
        Err(UnavailableReason::ShapeChanged)
    );
}
