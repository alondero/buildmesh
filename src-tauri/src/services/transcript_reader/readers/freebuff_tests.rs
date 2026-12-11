use super::*;

fn fixture() -> String {
    std::fs::read_to_string(crate::services::transcript_reader::test_support::fixture(
        "freebuff",
        "chat-messages.json",
    ))
    .unwrap()
}

#[test]
fn parses_dialogue_tools_and_the_final_message() {
    let parsed = parse_document(&fixture(), 10, MAX_TURN_TEXT);
    assert!(!parsed.saw_malformed);
    assert_eq!(parsed.turns.len(), 2, "the mode divider is not a turn");
    assert_eq!(parsed.turns[0].role, "user");
    assert_eq!(parsed.turns[0].text, "Inspect the circuit handoff");
    assert_eq!(parsed.turns[1].role, "assistant");
    assert_eq!(
        parsed.turns[1].text, "Checking the workspace.\n\nThe handoff is ready and verified.",
        "reasoning blocks are not the assistant's visible text"
    );
    assert_eq!(parsed.turns[1].tool_calls.len(), 1);
    assert_eq!(parsed.turns[1].tool_calls[0].name, "run_terminal_command");
    assert_eq!(
        parsed.turns[1].tool_calls[0].input["command"],
        serde_json::json!("npm test")
    );
    assert_eq!(
        parsed.last_assistant_message.as_deref(),
        Some("The handoff is ready and verified.")
    );
}

#[test]
fn a_seeded_empty_chat_is_quiet_and_a_non_array_is_malformed() {
    let empty = parse_document("[]", 10, MAX_TURN_TEXT);
    assert!(empty.turns.is_empty());
    assert!(!empty.saw_malformed);
    assert!(parse_document("{\"messages\":[]}", 10, MAX_TURN_TEXT).saw_malformed);
    assert!(parse_document("[not json", 10, MAX_TURN_TEXT).saw_malformed);
}

#[test]
fn the_window_keeps_the_most_recent_turns() {
    let parsed = parse_document(&fixture(), 1, MAX_TURN_TEXT);
    assert_eq!(parsed.turns.len(), 1);
    assert_eq!(parsed.turns[0].role, "assistant");
}

#[test]
fn completed_turn_names_the_finished_message() {
    let completion = completed_turn(&fixture()).expect("a complete last message");
    assert_eq!(completion.turn_id, "ai-1796921136991-dc7647c2b65628");
    assert_eq!(completion.completed_at_ms, 1_796_921_136_991);
    assert_eq!(
        completion.final_report.as_deref(),
        Some("The handoff is ready and verified.")
    );
}

#[test]
fn an_unfinished_errored_or_unanswered_chat_is_not_a_completed_turn() {
    let unfinished = fixture().replace("\"isComplete\": true", "\"isComplete\": false");
    assert!(completed_turn(&unfinished).is_none());

    let mut errored: Vec<serde_json::Value> = serde_json::from_str(&fixture()).unwrap();
    errored.push(serde_json::json!({
        "id": "error-1796921140000",
        "variant": "error",
        "content": "Network error",
        "timestamp": "16:46"
    }));
    assert!(completed_turn(&serde_json::to_string(&errored).unwrap()).is_none());

    let mut unanswered: Vec<serde_json::Value> = serde_json::from_str(&fixture()).unwrap();
    unanswered.push(serde_json::json!({
        "id": "user-1796921150000",
        "variant": "user",
        "content": "And the next thing",
        "timestamp": "16:47"
    }));
    assert!(completed_turn(&serde_json::to_string(&unanswered).unwrap()).is_none());

    assert!(completed_turn("[]").is_none());
}

#[test]
fn a_complete_message_without_a_dated_id_is_not_a_completed_turn() {
    let undated = fixture().replace("ai-1796921136991-dc7647c2b65628", "ai-restored");
    assert!(completed_turn(&undated).is_none());
}

#[test]
fn subagent_blocks_and_file_reads_name_their_subject() {
    let document = r#"[
      {"id":"user-1","variant":"user","content":"Look around"},
      {"id":"ai-1796921136991-a","variant":"ai","content":"","isComplete":true,"blocks":[
        {"type":"tool","toolName":"read_files","input":{"paths":["src/a.rs","src/b.rs"]}},
        {"type":"agent","agentType":"file-picker","agentName":"File Picker","initialPrompt":"find the reader","blocks":[]},
        {"type":"text","content":"Found it.","textType":"text"}
      ]}
    ]"#;
    let parsed = parse_document(document, 10, MAX_TURN_TEXT);
    let calls = &parsed.turns[1].tool_calls;
    assert_eq!(calls.len(), 2);
    let reader = FreebuffAdapter;
    let read = reader.describe_tool_call(&calls[0]);
    assert_eq!(read.tool, "read_files");
    assert_eq!(read.target.as_deref(), Some("src/a.rs, src/b.rs"));
    let agent = reader.describe_tool_call(&calls[1]);
    assert_eq!(agent.tool, "file-picker");
    assert_eq!(agent.target.as_deref(), Some("find the reader"));
}

#[test]
fn a_saved_chat_completes_when_the_file_was_written() {
    let reader = FreebuffAdapter;
    let saved_after_the_answer_began = 1_796_921_147_690;
    let completion = reader
        .completed_turn_saved_at(&fixture(), saved_after_the_answer_began)
        .expect("a complete last message");
    assert_eq!(completion.completed_at_ms, saved_after_the_answer_began);
    assert_eq!(completion.turn_id, "ai-1796921136991-dc7647c2b65628");

    let restored_with_an_old_file_time = 86_400_000;
    assert_eq!(
        reader
            .completed_turn_saved_at(&fixture(), restored_with_an_old_file_time)
            .unwrap()
            .completed_at_ms,
        1_796_921_136_991,
        "the answering message's own time is the floor"
    );
}
