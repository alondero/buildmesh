use super::*;

const ID: &str = "session_01AbCdEfGhJkLmNpQrStUvWx";

#[test]
fn a_message_can_never_be_read_as_an_option() {
    let args = send_args(ID, "--dangerous");
    assert_eq!(args[args.len() - 2..], ["--", "--dangerous"]);
    assert_eq!(args[1..3], ["--cloud", ID]);
}

fn failed(error: &str) -> Delivery {
    let reply = serde_json::json!({ "ok": false, "session_id": ID, "error": error });
    read_reply(ID, false, &reply.to_string(), "")
}

#[test]
fn only_an_explicit_ok_counts_as_sent() {
    let ok = format!(r#"{{"ok":true,"session_id":"{ID}","url":"https://claude.ai/code/{ID}"}}"#);
    assert_eq!(read_reply(ID, true, &ok, ""), Delivery::Sent);
    assert!(matches!(
        read_reply(ID, true, "done", ""),
        Delivery::Unknown(_)
    ));
    assert!(matches!(
        read_reply(ID, false, "", ""),
        Delivery::Unknown(_)
    ));
}

#[test]
fn the_documented_errors_are_refusals() {
    for error in [
        format!("Session not found: {ID}"),
        format!("Error: failed to send message to cloud session {ID}: Session not found: {ID}"),
        format!("cloud session {ID} is archived and cannot accept new messages"),
    ] {
        assert_eq!(failed(&error), Delivery::Refused(error.clone()));
    }
    for stderr in [
        "Error: Cloud sessions aren't available with Amazon Bedrock.",
        "Error: Cloud sessions are disabled by your organization's policy. Contact your organization admin to enable them.",
        "Error: Cloud sessions need a claude.ai sign-in. Run `claude auth login`.",
        "error: unknown option '--cloud'",
    ] {
        assert_eq!(
            read_reply(ID, false, "", stderr),
            Delivery::Refused(stderr.into())
        );
    }
}

#[test]
fn a_familiar_phrase_inside_another_error_stays_unknown() {
    for error in [
        "connection reset".to_string(),
        "502 from upstream: host not found".to_string(),
        "403 Forbidden".to_string(),
        "Unauthorized".to_string(),
        "the reply was archived before it could be read".to_string(),
        format!("failed to send message to cloud session {ID}: request timed out"),
        "Session not found: session_01AAAAAAAAAAAAAAAAAAAAAA".to_string(),
    ] {
        assert!(matches!(failed(&error), Delivery::Unknown(_)), "{error}");
    }
}

#[test]
fn a_cli_that_never_started_is_a_refusal_and_a_timeout_is_unknown() {
    let missing = crate::process_util::command_no_window("buildmesh-no-such-program");
    let run = run_command_reporting_start(missing, "Claude cloud message", SEND_TIMEOUT);
    assert!(matches!(read_output(ID, run), Delivery::Refused(_)));
    let timed_out = CommandFailure {
        started: true,
        message: "failed to spawn is only text here".into(),
    };
    assert!(matches!(
        read_output(ID, Err(timed_out)),
        Delivery::Unknown(_)
    ));
}

#[test]
fn a_bad_session_or_an_empty_message_never_starts_the_cli() {
    assert!(matches!(send("/tmp", "nope", "hi"), Delivery::Refused(_)));
    assert!(matches!(send("/tmp", ID, "  "), Delivery::Refused(_)));
}

#[test]
fn a_command_shim_gets_one_line_and_long_text_is_shortened() {
    assert!(is_command_shim(Some(Path::new("claude.CMD"))));
    assert!(!is_command_shim(Some(Path::new("claude.exe"))));
    assert_eq!(prepare_message("a\n\nb", true), "a b");
    assert_eq!(prepare_message(" a\nb ", false), "a\nb");
    let long = prepare_message(&"é".repeat(MAX_MESSAGE_CHARS + 1), false);
    assert!(long.ends_with("[shortened by Buildmesh]"));
}
