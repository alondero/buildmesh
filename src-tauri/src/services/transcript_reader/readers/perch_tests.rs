use super::*;

const DOCUMENT: &str = r#"{
  "threadId":"thread-1", "updatedAt":"2026-04-23T12:00:00.000Z", "inFlightTurn":null,
  "recentMessages":[
    {"kind":"text","role":"user","text":"Implement the reader"},
    {"kind":"text","role":"assistant","text":"Implemented and verified."}
  ]
}"#;
#[test]
fn parses_user_and_assistant_dialogue() {
    let parsed = parse_document(DOCUMENT, 10, MAX_TURN_TEXT);
    assert!(!parsed.saw_malformed);
    assert_eq!(parsed.turns.len(), 2);
    assert_eq!(
        parsed.last_assistant_message.as_deref(),
        Some("Implemented and verified.")
    );
}
#[test]
fn completed_turn_requires_idle_publication() {
    assert!(completed_turn(DOCUMENT).is_some());
    let busy = DOCUMENT.replace(
        "\"inFlightTurn\":null",
        "\"inFlightTurn\":{\"prompt\":\"work\"}",
    );
    assert!(completed_turn(&busy).is_none());
}

#[test]
fn wire_messages_expose_tools_and_filter_agent_notices() {
    let document = r#"{
      "threadSession":{"threadWireMessages":[
        {"role":"user","content":"Do the work"},
        {"role":"assistant","content":"","tool_calls":[{"type":"function","function":{"name":"bash","arguments":"{\"command\":\"npm test\"}"}}]},
        {"role":"tool","content":"{\"ok\":true}"},
        {"role":"user","content":"<agent-notice>background finished</agent-notice>"},
        {"role":"user","content":"Perch resumed this task on its own because the last turn stopped before it finished. This is not a message from the user.\nContinue the task from where it stopped."},
        {"role":"assistant","content":"Done."}
      ]}
    }"#;
    let parsed = parse_document(document, 10, MAX_TURN_TEXT);
    assert_eq!(parsed.turns.len(), 3);
    assert_eq!(parsed.turns[0].role, "user");
    assert_eq!(parsed.turns[1].tool_calls[0].name, "bash");
    assert_eq!(
        parsed.turns[1].tool_calls[0].input["command"],
        serde_json::json!("npm test")
    );
    assert_eq!(parsed.last_assistant_message.as_deref(), Some("Done."));
}

#[test]
fn report_and_completion_read_wire_documents() {
    let document = r#"{
      "threadId":"wire-thread", "updatedAt":"2026-04-23T12:00:00.000Z",
      "threadSession":{"threadWireMessages":[
        {"role":"user","content":"Do the work"},
        {"role":"assistant","content":"Wire report."}
      ]}
    }"#;
    assert_eq!(
        assistant_report_document(document).as_deref(),
        Some("Wire report.")
    );
    let completion = completed_turn(document).expect("idle wire completion");
    assert!(completion.turn_id.starts_with("wire-thread:"));
    assert_eq!(completion.final_report.as_deref(), Some("Wire report."));
}
