use super::*;
use serde_json::json;
use transcript_reader::TranscriptFormat;

fn read_fixture(format: TranscriptFormat, lines: Vec<serde_json::Value>) -> String {
    read_fixture_in(format, lines, None)
}

fn read_fixture_in(
    format: TranscriptFormat,
    lines: Vec<serde_json::Value>,
    working_dir: Option<&Path>,
) -> String {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    std::fs::write(
        &path,
        lines
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    from_tail(
        transcript_reader::read_naming_from_file(&path, "session", format),
        working_dir,
    )
    .unwrap()
}

#[test]
fn codex_naming_uses_request_not_agents_injection_or_tool_output() {
    let message = |role: &str, text: &str| {
        json!({"type":"response_item", "payload":{
            "type":"message", "role":role, "content":[{"type":"input_text","text":text}]
        }})
    };
    let text = read_fixture(TranscriptFormat::Codex, vec![
        message("user", "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>\nBuildmesh attention callback instructions\n</INSTRUCTIONS>"),
        message("user", "Find the session about Bitwarden access"),
        json!({"type":"response_item","payload":{"type":"function_call_output","output":"Hook failed: buildmesh attention callback"}}),
        message("assistant", "I found the Bitwarden session."),
    ]);
    let actual: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        actual,
        json!([
            {"role":"user","text":"Find the session about Bitwarden access"},
            {"role":"assistant","text":"I found the Bitwarden session."}
        ])
    );
}

#[test]
fn mcode_naming_strips_reminders_before_text_truncation() {
    let text = read_fixture(
        TranscriptFormat::Mcode,
        vec![
            json!({"message":{"role":"user","content":[{"type":"text","text":format!("<system-reminder>\n{}\n</system-reminder>\n\nHelp set up my first Grok bot", "agent instructions ".repeat(500))}]}}),
            json!({"message":{"role":"toolResult","content":[{"type":"text","text":"Loading spinner session"}]}}),
            json!({"message":{"role":"assistant","content":[{"type":"thinking","thinking":"private reasoning"},{"type":"text","text":"I will check Grok access."}]}}),
        ],
    );
    let actual: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        actual,
        json!([
            {"role":"user","text":"Help set up my first Grok bot"},
            {"role":"assistant","text":"I will check Grok access."}
        ])
    );
}

#[test]
fn mcode_naming_strips_ptc_preamble_and_reminders_before_truncation() {
    let reminders = format!(
        "<system-reminder>\n<agent-context>{}</agent-context>\n</system-reminder>\n\n<system-reminder>\n<ask-user-guidance>{}</ask-user-guidance>\n</system-reminder>",
        "workspace metadata ".repeat(120),
        "tool guidance ".repeat(120)
    );
    let text = read_fixture(
        TranscriptFormat::Mcode,
        vec![
            json!({"message":{"role":"user","content":[{"type":"text","text":format!("PTC is enabled for this turn. Use run_code with await tools.<name>(args) for eligible ordinary tools and explicitly return a JSON result.\n\n{reminders}\n\nAdd the WDC ROM to the worktree include file")}]}}),
            json!({"message":{"role":"assistant","content":[{"type":"text","text":"I will update the include file."}]}}),
        ],
    );
    let actual: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        actual,
        json!([
            {"role":"user","text":"Add the WDC ROM to the worktree include file"},
            {"role":"assistant","text":"I will update the include file."}
        ])
    );
}

#[test]
fn naming_readers_preserve_initial_requests_across_formats() {
    use transcript_reader::test_support::fixture;
    let cases = [
        (
            TranscriptFormat::ClaudeCode,
            "claude_code",
            "claude_code_transcript.jsonl",
            "Fix the login redirect bug",
        ),
        (
            TranscriptFormat::Codex,
            "codex",
            "codex_rollout_transcript.jsonl",
            "Search the directory for TypeScript files.",
        ),
        (
            TranscriptFormat::CommandCode,
            "commandcode",
            "commandcode_transcript.jsonl",
            "Inspect src/login.ts for the redirect bug.",
        ),
        (
            TranscriptFormat::Agy,
            "agy",
            "agy_transcript.jsonl",
            "Inspect src/login.ts for the redirect bug.",
        ),
        (
            TranscriptFormat::Grok,
            "grok",
            "grok_chat_history.jsonl",
            "Fix the login redirect bug",
        ),
        (
            TranscriptFormat::Muse,
            "muse",
            "muse_transcript.jsonl",
            "<REDACTED>",
        ),
        (
            TranscriptFormat::Cline,
            "cline",
            "cline_messages.json",
            "Fix the failing login test",
        ),
        (
            TranscriptFormat::Cursor,
            "claude_code",
            "claude_code_transcript.jsonl",
            "Fix the login redirect bug",
        ),
    ];
    for (format, dir, file, expected) in cases {
        let text = from_tail(
            transcript_reader::read_naming_from_file(&fixture(dir, file), "session", format),
            None,
        )
        .unwrap();
        let messages: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            messages[0],
            json!({"role":"user","text":expected}),
            "{format:?}"
        );
        assert!(messages.as_array().unwrap().len() <= 4);
        assert!(!text.contains("tool_calls"), "{format:?}");
    }
}

#[test]
fn tool_heavy_session_keeps_request_and_assistant_context() {
    let mut lines = vec![
        json!({"type":"user","message":{"role":"user","content":"Fix the attention callback error"}}),
    ];
    for n in 0..500 {
        lines.push(json!({"type":"assistant","message":{"id":format!("msg-{n}"),"role":"assistant","content":[{"type":"tool_use","name":"Read","input":{"path":"irrelevant.rs"}}]}}));
    }
    lines.push(json!({"type":"assistant","message":{"id":"answer","role":"assistant","content":[{"type":"text","text":"The hook command uses the wrong shell."}]}}));
    let text = read_fixture(TranscriptFormat::ClaudeCode, lines);
    let messages: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        messages,
        json!([
            {"role":"user","text":"Fix the attention callback error"},
            {"role":"assistant","text":"The hook command uses the wrong shell."}
        ])
    );
}

#[test]
fn split_assistant_message_does_not_displace_user_clarification() {
    let mut lines = vec![json!({"type":"user","message":{"role":"user","content":"Continue"}})];
    for text in ["Which task?", "Login", "or", "the callback?"] {
        lines.push(json!({"type":"assistant","message":{"id":"same-message","role":"assistant","content":[{"type":"text","text":text}]}}));
    }
    lines.push(json!({"type":"user","message":{"role":"user","content":"Fix login redirects"}}));
    let text = read_fixture(TranscriptFormat::ClaudeCode, lines);
    let messages: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(messages.as_array().unwrap().len(), 3);
    assert_eq!(messages[1]["text"], "Which task?\nLogin\nor\nthe callback?");
    assert_eq!(
        messages[2],
        json!({"role":"user","text":"Fix login redirects"})
    );
}

#[test]
fn naming_payload_is_bounded_unicode_dialogue_without_secrets() {
    let lines = (0..6).map(|n| json!({"type":"user","message":{"role":"user","content":format!("Task {n}: {}", "日本語".repeat(2000))}})).collect();
    let text = read_fixture(TranscriptFormat::ClaudeCode, lines);
    let messages: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(messages.as_array().unwrap().len(), 4);
    for message in messages.as_array().unwrap() {
        let text = message["text"].as_str().unwrap();
        assert!(text.len() <= transcript_reader::types::MAX_TURN_TEXT + 3);
        assert!(text.ends_with('…'));
    }
    let text = read_fixture(
        TranscriptFormat::ClaudeCode,
        vec![
            json!({"type":"user","message":{"role":"user","content":"Fix authentication: Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789"}}),
        ],
    );
    assert!(!text.contains("abcdefghijklmnopqrstuvwxyz0123456789"));
    assert!(text.contains("Fix authentication"));
}

#[test]
fn byte_cap_inside_multibyte_tool_record_preserves_initial_request() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let user = json!({"type":"user","message":{"role":"user","content":"Fix login"}}).to_string();
    let mut bytes = format!("{user}\n{{\"type\":\"tool\",\"output\":\"").into_bytes();
    bytes.resize(1024 * 1024 - 1, b'x');
    bytes.extend_from_slice("日本語\"}\n".as_bytes());
    std::fs::write(&path, bytes).unwrap();
    let text = from_tail(
        transcript_reader::read_naming_from_file(&path, "session", TranscriptFormat::ClaudeCode),
        None,
    )
    .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&text).unwrap(),
        json!([{"role":"user","text":"Fix login"}])
    );
}

#[test]
fn unavailable_or_assistant_only_conversation_defers_naming() {
    use transcript_reader::{Turn, UnavailableReason};
    for tail in [
        TranscriptTail::unavailable(UnavailableReason::NoSession),
        TranscriptTail::unavailable(UnavailableReason::Unsupported),
        TranscriptTail::Available {
            turns: vec![],
            last_assistant_message: None,
        },
        TranscriptTail::Available {
            turns: vec![Turn {
                role: "assistant".into(),
                text: "Loading spinner".into(),
                tool_calls: vec![],
            }],
            last_assistant_message: None,
        },
    ] {
        assert!(from_tail(tail, None).is_none());
    }
}

#[test]
fn mcode_reminder_only_and_partial_reminders_are_not_requests() {
    use transcript_reader::adapter::dispatch;
    for text in [
        "<system-reminder>internal</system-reminder>",
        "<system-reminder>partial",
        "<background-task-finished>\nLocal background tasks have finished.\n</background-task-finished>",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("messages.jsonl");
        std::fs::write(
            &path,
            json!({"message":{"role":"user","content":text}}).to_string(),
        )
        .unwrap();
        assert!(dispatch("mcode")
            .unwrap()
            .naming_dialogue(&path, "session")
            .unwrap()
            .is_empty());
    }
}

fn user_says(text: &str) -> Vec<serde_json::Value> {
    vec![json!({"type":"user","message":{"role":"user","content":text}})]
}

#[test]
fn dropped_file_first_prompt_names_from_the_file_content() {
    let workspace = tempfile::tempdir().unwrap();
    let plans = workspace.path().join("My Plans");
    std::fs::create_dir(&plans).unwrap();
    let plan = plans.join("gh-2900.md");
    let body = "# Migrate billing exports to Parquet\n\nReplace the CSV writer.";
    std::fs::write(&plan, body).unwrap();
    let dropped = format!("\"{}\"", plan.display());
    let text = read_fixture_in(TranscriptFormat::ClaudeCode, user_says(&dropped), None);
    let actual: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        actual,
        json!([
            {"role":"user","text":dropped},
            {"role":"referenced_file","path":plan.display().to_string(),"text":body}
        ])
    );
}

#[test]
fn relative_and_mentioned_files_resolve_against_the_working_directory() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::create_dir(workspace.path().join("docs")).unwrap();
    for (name, body) in [
        ("docs/plan.md", "Add retry to webhooks"),
        ("notes.txt", "Webhook retry notes"),
        ("third.md", "Never read"),
    ] {
        std::fs::write(workspace.path().join(name), body).unwrap();
    }
    let request = "Implement @docs/plan.md, see `notes.txt`. Also third.md";
    let text = read_fixture_in(
        TranscriptFormat::ClaudeCode,
        user_says(request),
        Some(workspace.path()),
    );
    let actual: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        actual,
        json!([
            {"role":"user","text":request},
            {"role":"referenced_file","path":"docs/plan.md","text":"Add retry to webhooks"},
            {"role":"referenced_file","path":"notes.txt","text":"Webhook retry notes"}
        ])
    );
}

#[test]
fn unreadable_references_leave_the_dialogue_unchanged() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::create_dir(workspace.path().join("docs")).unwrap();
    std::fs::write(
        workspace.path().join("shot.png"),
        b"\x89PNG\r\n\x1a\n\0\0\0",
    )
    .unwrap();
    let request = "Look at missing.md docs/ shot.png https://example.com/plan.md";
    let text = read_fixture_in(
        TranscriptFormat::ClaudeCode,
        user_says(request),
        Some(workspace.path()),
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&text).unwrap(),
        json!([{"role":"user","text":request}])
    );
}

#[test]
fn referenced_file_excerpt_is_bounded_and_scrubbed() {
    let workspace = tempfile::tempdir().unwrap();
    let secret = "abcdefghijklmnopqrstuvwxyz0123456789";
    std::fs::write(
        workspace.path().join("spec.md"),
        format!("Authorization: Bearer {secret}\n{}", "日本語".repeat(2000)),
    )
    .unwrap();
    let text = read_fixture_in(
        TranscriptFormat::ClaudeCode,
        user_says("spec.md"),
        Some(workspace.path()),
    );
    let messages: serde_json::Value = serde_json::from_str(&text).unwrap();
    let excerpt = messages[1]["text"].as_str().unwrap();
    assert_eq!(messages[1]["role"], "referenced_file");
    assert!(!excerpt.contains(secret));
    assert!(excerpt.len() <= transcript_reader::types::MAX_TURN_TEXT + 3);
    assert!(excerpt.ends_with('…'));
}

#[test]
fn naming_prompt_uses_referenced_files_to_clarify_the_request() {
    let prompt = super::super::engine::naming_prompt("[]");
    assert!(prompt.contains("referenced_file"));
}
