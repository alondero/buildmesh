use super::*;

#[test]
fn agy_tool_results_are_not_assistant_messages() {
    let call = r#"{"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"Checking the icon.","tool_calls":[{"name":"run_command","args":{"CommandLine":"ls"}}]}"#;
    let result = r#"{"source":"MODEL","type":"RUN_COMMAND","status":"DONE","content":"Created At: 2026-12-22T08:12:31Z\nCompleted At: 2026-12-22T08:12:36Z\nCommand exited with code 0. Command output: ok"}"#;
    let search = r#"{"source":"MODEL","type":"SEARCH_WEB","status":"DONE","content":"Created At: 2026-05-24T12:14:38Z\nCompleted At: 2026-05-24T12:14:43Z\nThe search returned."}"#;
    let prompt = r#"{"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"Fix the icon"}"#;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcript.jsonl");
    std::fs::write(&path, format!("{prompt}\n{call}\n{result}\n{search}\n")).unwrap();

    let parsed = AgyAdapter
        .recent_window(
            &path,
            "conv",
            crate::services::transcript_reader::glance::GLANCE_WINDOW,
        )
        .unwrap();
    assert!(!parsed.saw_malformed);
    let glance = crate::services::transcript_reader::glance::from_parsed(&parsed, None, |call| {
        AgyAdapter.describe_tool_call(call)
    });
    assert_eq!(glance.said, vec!["Checking the icon."]);
    assert_eq!(glance.last_message.as_deref(), Some("Checking the icon."));
    assert_eq!(glance.tool_calls_since_prompt, 1);

    assert!(AgyAdapter.line_has_assistant_text(call));
    assert!(!AgyAdapter.line_has_assistant_text(result));
    assert!(!AgyAdapter.line_has_assistant_text(search));
}

#[test]
fn agy_model_records_without_the_reply_type_are_not_replies() {
    for kind in [
        None,
        Some(serde_json::Value::Null),
        Some(serde_json::json!(7)),
        Some(serde_json::json!(true)),
        Some(serde_json::json!("VIEW_FILE")),
    ] {
        let mut record = serde_json::json!({"source":"MODEL","status":"DONE","content":"output"});
        if let Some(kind) = kind.clone() {
            record["type"] = kind;
        }
        let line = record.to_string();
        assert!(!AgyAdapter.line_has_assistant_text(&line), "type {kind:?}");
        let parsed = parse_agy_turns(std::iter::once(line), 10);
        assert!(parsed.turns.is_empty(), "type {kind:?}");
        assert_eq!(parsed.last_assistant_message, None, "type {kind:?}");
    }
}
