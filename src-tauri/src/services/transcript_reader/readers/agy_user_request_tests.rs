use super::*;
use serde_json::json;

fn user_turn_text(content: &str) -> String {
    let line = json!({
        "source": "USER_EXPLICIT",
        "type": "USER_INPUT",
        "status": "DONE",
        "content": content,
    })
    .to_string();
    let parsed = parse_agy_turns(std::iter::once(line), 10);
    assert_eq!(parsed.turns.len(), 1);
    assert_eq!(parsed.turns[0].role, "user");
    assert!(!parsed.saw_malformed);
    parsed.turns[0].text.clone()
}

#[test]
fn agy_user_request_envelope_and_metadata_are_unwrapped() {
    let content = "<USER_REQUEST>\npost comment to pr\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2027-01-02T11:09:53Z.\n</ADDITIONAL_METADATA>";
    assert_eq!(user_turn_text(content), "post comment to pr");
}

#[test]
fn agy_user_request_keeps_inline_closing_tag() {
    let content = "<USER_REQUEST>\nExplain </USER_REQUEST> tags\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2027-01-02T11:09:53Z.\n</ADDITIONAL_METADATA>";
    assert_eq!(user_turn_text(content), "Explain </USER_REQUEST> tags");
}

#[test]
fn agy_user_request_plain_prompt_passes_through() {
    let content = "  Fix the login redirect.\n";
    assert_eq!(user_turn_text(content), content);
}

#[test]
fn agy_user_request_unclosed_envelope_passes_through() {
    let content = "<USER_REQUEST>\nFix the login redirect.";
    assert_eq!(user_turn_text(content), content);
}

#[test]
fn agy_user_request_crlf_envelope_is_unwrapped() {
    let content = "<USER_REQUEST>\r\nFix the login redirect.\r\n</USER_REQUEST>\r\n<ADDITIONAL_METADATA>\r\nlocal time\r\n</ADDITIONAL_METADATA>";
    assert_eq!(user_turn_text(content), "Fix the login redirect.");
}
