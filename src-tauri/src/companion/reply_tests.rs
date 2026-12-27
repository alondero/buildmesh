use super::*;

fn problem(raw: &str) -> String {
    parse(raw).err().unwrap_or_else(|| panic!("accepted {raw}"))
}

#[test]
fn a_reply_is_read_through_fences_and_surrounding_prose() {
    for raw in [
        r#"{"response":"Two nodes wait."}"#,
        "```json\n{\"response\":\"Two nodes wait.\"}\n```",
        "Here is the answer:\n{\"response\":\"Two nodes wait.\"}\nDone.",
    ] {
        assert!(
            matches!(parse(raw), Ok(Reply::Final(text)) if text == "Two nodes wait."),
            "{raw}"
        );
    }
    let Ok(Reply::One(call)) = parse(r#"{"tool":"inspect_node","node_id":4}"#) else {
        panic!("one tool call")
    };
    assert_eq!(call.name, "inspect_node");
}

#[test]
fn several_lookups_share_a_turn_and_actions_never_do() {
    let Ok(Reply::Many(calls)) =
        parse(r#"{"calls":[{"tool":"inspect_node","node_id":4},{"tool":"get_machine_load"}]}"#)
    else {
        panic!("two lookups")
    };
    assert_eq!(
        calls
            .iter()
            .map(|call| call.name.as_str())
            .collect::<Vec<_>>(),
        ["inspect_node", "get_machine_load"]
    );
    for alone in [
        r#"{"tool":"terminate_nodes","node_ids":[1]}"#,
        r#"{"tool":"update_github_issue","mesh_id":1,"issue_number":2,"state":"closed"}"#,
        r#"{"tool":"navigate_ui","node_id":1}"#,
        r#"{"tool":"read_result","result":1}"#,
    ] {
        let raw = format!(r#"{{"calls":[{{"tool":"get_machine_load"}},{alone}]}}"#);
        assert!(problem(&raw).contains("on its own"), "{raw}");
    }
    let many = [r#"{"tool":"get_machine_load"}"#; MAX_CALLS + 1].join(",");
    for raw in [
        r#"{"calls":[]}"#.to_owned(),
        format!(r#"{{"calls":[{many}]}}"#),
    ] {
        assert!(problem(&raw).contains("1 to 8"), "{raw}");
    }
}

#[test]
fn a_reply_that_cannot_run_says_what_to_correct() {
    for (raw, expected) in [
        ("Let me look at the nodes first.", "no JSON object"),
        (r#"{"response":"cut off"#, "not valid JSON"),
        ("{\"response\":\"raw\nnewline\"}", "not valid JSON"),
        (r#"{"response":"  "}"#, "non-empty"),
        (
            r#"{"tool":"shell","command":"ls"}"#,
            "unknown variant `shell`",
        ),
        (r#"{"tool":"inspect_node"}"#, "missing field `node_id`"),
        (
            r#"{"tool":"get_machine_load","response":"x"}"#,
            "exactly one",
        ),
        (r#"{"thought":"hm"}"#, "exactly one"),
        (
            r#"{"tool":"get_machine_load"} {"tool":"get_usage_limits"}"#,
            "several JSON objects",
        ),
    ] {
        let problem = problem(raw);
        assert!(problem.contains(expected), "{raw}: {problem}");
    }
}
