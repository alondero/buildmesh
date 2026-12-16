use super::*;
use crate::services::transcript_reader::types::MAX_TURN_TEXT;

fn run_line(run_id: &str, kind: &str, mut event: serde_json::Value) -> String {
    if let serde_json::Value::Object(map) = &mut event {
        map.insert(
            "kind".to_string(),
            serde_json::Value::String(kind.to_string()),
        );
    }
    serde_json::json!({
        "schema_version": 1,
        "id": format!("record-{run_id}-{kind}"),
        "stream": {"kind": "session", "id": "sess-test"},
        "sequence": 1,
        "recorded_at": 0,
        "record_type": "event",
        "durability": "durable",
        "causation_id": null,
        "payload_type": "runtime.session",
        "payload_schema_version": 1,
        "payload": {"kind": "run", "run_id": run_id, "event": event},
    })
    .to_string()
}

fn task_started_line() -> String {
    serde_json::json!({
        "payload_type": "runtime.session.task",
        "payload": {"kind": "task", "event": {"kind": "started", "task_id": "task-1"}},
    })
    .to_string()
}

fn parse_lines(lines: Vec<String>) -> crate::services::transcript_reader::types::Parsed {
    MuseAdapter.parse(Box::new(lines.into_iter()), 10, MAX_TURN_TEXT)
}

#[test]
fn paired_started_and_display_share_one_user_turn_in_either_order() {
    let started_first = vec![
        run_line(
            "run-1",
            "started",
            serde_json::json!({"prompt": "Inspect the file."}),
        ),
        run_line(
            "run-1",
            "user_prompt_display",
            serde_json::json!({"prompt": "Inspect the file."}),
        ),
    ];
    let display_first = vec![
        run_line(
            "run-2",
            "user_prompt_display",
            serde_json::json!({"prompt": "Inspect the file."}),
        ),
        run_line(
            "run-2",
            "started",
            serde_json::json!({"prompt": "Inspect the file."}),
        ),
    ];

    for lines in [started_first, display_first] {
        let parsed = parse_lines(lines);
        assert_eq!(parsed.turns.len(), 1);
        assert_eq!(parsed.turns[0].role, "user");
        assert_eq!(parsed.turns[0].text, "Inspect the file.");
    }
}

#[test]
fn repeated_identical_prompts_in_separate_runs_remain_separate_turns() {
    let lines = vec![
        run_line(
            "run-1",
            "started",
            serde_json::json!({"prompt": "same text"}),
        ),
        run_line(
            "run-1",
            "user_prompt_display",
            serde_json::json!({"prompt": "same text"}),
        ),
        run_line(
            "run-1",
            "terminal",
            serde_json::json!({"terminal": "completed"}),
        ),
        run_line(
            "run-2",
            "started",
            serde_json::json!({"prompt": "same text"}),
        ),
        run_line(
            "run-2",
            "user_prompt_display",
            serde_json::json!({"prompt": "same text"}),
        ),
        run_line(
            "run-2",
            "terminal",
            serde_json::json!({"terminal": "completed"}),
        ),
    ];

    let parsed = parse_lines(lines);

    assert_eq!(parsed.turns.len(), 2);
    assert!(parsed.turns.iter().all(|turn| turn.role == "user"));
    assert!(parsed.turns.iter().all(|turn| turn.text == "same text"));
}

#[test]
fn started_only_prompt_remains_user_turn_and_task_started_is_ignored() {
    let lines = vec![
        task_started_line(),
        run_line(
            "run-1",
            "started",
            serde_json::json!({"prompt": "Inline prompt"}),
        ),
    ];

    let parsed = parse_lines(lines);

    assert_eq!(parsed.turns.len(), 1);
    assert_eq!(parsed.turns[0].role, "user");
    assert_eq!(parsed.turns[0].text, "Inline prompt");
}
