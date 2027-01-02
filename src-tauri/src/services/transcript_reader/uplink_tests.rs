use super::super::types::Turn;
use super::*;
use serde_json::json;

fn user(text: &str) -> Turn {
    Turn {
        role: "user".to_string(),
        text: text.to_string(),
        tool_calls: Vec::new(),
    }
}

fn agent(text: &str, calls: &[(&str, serde_json::Value)]) -> Turn {
    Turn {
        role: "assistant".to_string(),
        text: text.to_string(),
        tool_calls: calls
            .iter()
            .map(|(name, input)| ToolCall {
                name: name.to_string(),
                input: input.clone(),
            })
            .collect(),
    }
}

fn shaped(turns: Vec<Turn>, text_follows_tools: bool) -> Projection {
    let parsed = Parsed {
        turns,
        last_assistant_message: None,
        saw_malformed: false,
    };
    project(
        &parsed,
        DEFAULT_TURNS,
        Some(1),
        text_follows_tools,
        super::super::glance::describe_tool_call,
    )
}

fn one(name: &str, input: serde_json::Value) -> UplinkStep {
    let projection = shaped(vec![agent("", &[(name, input)])], false);
    let [UplinkEntry::Work { steps, .. }] = projection.entries.as_slice() else {
        panic!("one run of work: {:?}", projection.entries);
    };
    steps[0].clone()
}

fn outline(projection: &Projection) -> Vec<String> {
    projection
        .entries
        .iter()
        .map(|entry| match entry {
            UplinkEntry::Prompt { text, .. } => format!("prompt {text}"),
            UplinkEntry::Reply { text, .. } => format!("reply {text}"),
            UplinkEntry::Work { steps, .. } => format!("work {}", steps.len()),
        })
        .collect()
}

#[test]
fn steps_without_words_between_them_are_one_run() {
    let bash = || ("Bash", json!({"command": "ls"}));
    let projection = shaped(
        vec![
            user("Fix it"),
            agent("Looking.", &[bash()]),
            agent("", &[bash(), bash()]),
            agent("Done.", &[]),
        ],
        false,
    );
    assert_eq!(
        outline(&projection),
        ["prompt Fix it", "reply Looking.", "work 3", "reply Done."]
    );
    assert!(!projection.has_earlier);
    assert!(!projection.mid_step);
}

#[test]
fn a_reader_that_folds_a_run_closes_it_with_the_answer() {
    let turns = || {
        vec![
            user("Fix it"),
            agent("Done.", &[("shell", json!({"cmd": "ls"}))]),
        ]
    };
    assert_eq!(
        outline(&shaped(turns(), true)),
        ["prompt Fix it", "work 1", "reply Done."]
    );
    let stepwise = shaped(turns(), false);
    assert_eq!(
        outline(&stepwise),
        ["prompt Fix it", "reply Done.", "work 1"]
    );
    assert!(stepwise.mid_step);
}

#[test]
fn harness_tool_names_share_one_vocabulary() {
    for (tool, expected) in [
        ("Bash", UplinkStepKind::Command),
        ("exec_command", UplinkStepKind::Command),
        ("run_terminal_cmd", UplinkStepKind::Command),
        ("run_shell_command", UplinkStepKind::Command),
        ("Edit", UplinkStepKind::Edit),
        ("apply_patch", UplinkStepKind::Edit),
        ("search_replace", UplinkStepKind::Search),
        ("read_file", UplinkStepKind::Read),
        ("Grep", UplinkStepKind::Search),
        ("list_dir", UplinkStepKind::Search),
        ("WebFetch", UplinkStepKind::Web),
        ("web_search", UplinkStepKind::Web),
        ("TodoWrite", UplinkStepKind::Plan),
        ("update_plan", UplinkStepKind::Plan),
        ("Task", UplinkStepKind::Agent),
        ("mcp__linear__get_issue", UplinkStepKind::Other),
    ] {
        assert_eq!(kind(tool, false), expected, "{tool}");
    }
    let replace = one(
        "search_replace",
        json!({"file_path": "a.rs", "old_string": "a", "new_string": "b"}),
    );
    assert_eq!(
        replace.kind,
        UplinkStepKind::Edit,
        "what a call carries outranks what it is called"
    );
}

#[test]
fn edits_carry_their_change() {
    let edit = one(
        "Edit",
        json!({"file_path": "src/a.ts", "old_string": "let a;\nlet b;", "new_string": "let c;", "replace_all": false}),
    );
    assert_eq!(edit.target.as_deref(), Some("src/a.ts"));
    assert_eq!(edit.diff.as_deref(), Some("-let a;\n-let b;\n+let c;"));
    assert_eq!(edit.detail.as_deref(), Some("replace_all: false"));

    let write = one("Write", json!({"file_path": "b.txt", "content": "hi"}));
    assert_eq!(write.diff.as_deref(), Some("+hi"));
    assert_eq!(write.detail, None);

    let multi = one(
        "MultiEdit",
        json!({"file_path": "a", "edits": [
            {"old_string": "1", "new_string": "2"},
            {"old_string": "", "new_string": "3"}]}),
    );
    assert_eq!(multi.diff.as_deref(), Some("-1\n+2\n+3"));

    let patch = "*** Begin Patch\n*** Update File: src/a.rs\n@@\n-a\n+b\n*** End Patch";
    for input in [json!(patch), json!({ "input": patch })] {
        let step = one("apply_patch", input);
        assert_eq!(step.target.as_deref(), Some("src/a.rs"));
        assert_eq!(step.diff.as_deref(), Some(patch));
        assert_eq!(step.detail, None);
    }
}

#[test]
fn detail_says_only_what_the_target_does_not() {
    assert_eq!(one("Bash", json!({"command": "ls"})).detail, None);
    let long = one("Bash", json!({"command": "a\nb", "timeout": 5}));
    assert_eq!(long.target.as_deref(), Some("a b"));
    assert_eq!(long.detail.as_deref(), Some("command:\na\nb\ntimeout: 5"));
    let huge = one("x", json!({"note": "y".repeat(DETAIL_BYTES * 2)}));
    assert!(huge.detail.unwrap().len() <= DETAIL_BYTES + '…'.len_utf8());
}

fn keys(projection: &Projection) -> Vec<&str> {
    projection.entries.iter().map(UplinkEntry::key).collect()
}

#[test]
fn keys_survive_growth_and_a_sliding_window() {
    let turns = vec![
        user("one"),
        agent("1", &[]),
        user("continue"),
        agent("2", &[]),
        user("continue"),
        agent("3", &[("Bash", json!({"command": "ls"}))]),
    ];
    let before = shaped(turns.clone(), false);
    let mut grown = turns.clone();
    grown.push(agent("", &[("Bash", json!({"command": "pwd"}))]));
    let after = shaped(grown, false);
    assert_eq!(keys(&before), keys(&after), "the open run grew in place");
    assert_ne!(before.revision, after.revision);

    let slid = shaped(turns[1..].to_vec(), false);
    assert_eq!(keys(&before)[3..], keys(&slid)[2..]);
}

#[test]
fn a_tail_is_served_only_from_a_key_that_means_one_entry() {
    let projection = shaped(
        (0..6)
            .flat_map(|_| [user("again"), agent("ok", &[])])
            .collect(),
        false,
    );
    let repeated = keys(&projection)[4].to_string();
    assert_eq!(since(&projection.entries, &repeated), None);

    let projection = shaped(
        (0..4)
            .flat_map(|n| [user(&format!("ask {n}")), agent("ok", &[])])
            .collect(),
        false,
    );
    let key = keys(&projection)[6].to_string();
    assert_eq!(since(&projection.entries, &key).unwrap().len(), 2);
    let edge = keys(&projection)[1].to_string();
    assert_eq!(since(&projection.entries, &edge), None);
    assert_eq!(since(&projection.entries, "gone"), None);
}

#[test]
fn a_clipped_window_says_there_is_more() {
    let clipped = shaped(vec![agent("mid answer", &[])], false);
    assert!(clipped.has_earlier);
    let parsed = Parsed {
        turns: vec![user("a"), user("b")],
        last_assistant_message: None,
        saw_malformed: false,
    };
    assert!(
        project(
            &parsed,
            2,
            None,
            false,
            super::super::glance::describe_tool_call
        )
        .has_earlier
    );
}
