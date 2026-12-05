use super::report_turn_finished;

#[test]
fn commandcode_native_committed_response_is_not_turn_completion() {
    let lines = [
        r#"{"type":"message","id":"tool-message","message":{"role":"assistant","content":[{"type":"text","text":"Checking."},{"type":"tool_use","id":"call","name":"shell_command"}],"meta":{"source":"model","messageId":"model-tool"}}}"#.to_string(),
        r#"{"type":"message","id":"result","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call","content":"passed"}],"meta":{"source":"tool","messageId":"tool-result"}}}"#.to_string(),
        r#"{"type":"message","id":"final","message":{"role":"assistant","content":[{"type":"text","text":"Done. Tests passed."}],"meta":{"source":"model","createdAt":1789047857877,"messageId":"model-final"}}}"#.to_string(),
    ];
    assert!(!report_turn_finished(&lines));
}

#[test]
fn explicit_terminal_envelope_finishes_only_the_current_turn() {
    let report = r#"{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Done."}],"meta":{"source":"model","messageId":"final"}}}"#.to_string();
    let complete = r#"{"type":"turn_complete"}"#.to_string();
    let user = r#"{"type":"message","message":{"role":"user","content":[{"type":"text","text":"keep going"}]}}"#.to_string();

    assert!(report_turn_finished(&[report.clone(), complete.clone()]));
    assert!(!report_turn_finished(&[report, complete, user]));
}
