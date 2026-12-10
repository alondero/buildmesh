use super::*;
use std::io::{Read, Write};

fn call(state: &str, extra: &[&str]) -> Vec<String> {
    let mut args: Vec<String> = [
        "pane",
        "report-agent",
        "41",
        "--source",
        "perch",
        "--agent",
        "perch",
        "--state",
        state,
        "--seq",
        "1796920713917",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    args.extend(extra.iter().map(|arg| (*arg).to_owned()));
    args.extend(
        [
            "--agent-session-id",
            "thread-1",
            "--",
            "perch",
            "--thread",
            "thread-1",
            "--permission",
            "default",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    args
}

fn words(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

#[test]
fn every_pane_call_is_claimed_so_the_application_never_opens_for_one() {
    assert!(is_pane_call(&call("idle", &[])));
    assert!(is_pane_call(&words(&["pane", "--help"])));
    assert!(is_pane_call(&words(&["pane", "split", "--help"])));
    assert!(is_pane_call(&words(&["pane"])));
    for other in [
        words(&[]),
        words(&["report-agent", "pane"]),
        words(&["--crash-watchdog"]),
    ] {
        assert!(!is_pane_call(&other), "{other:?}");
    }
}

#[test]
fn a_report_from_another_agent_is_not_a_perch_report() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("turn-started");
    let foreign = words(&[
        "pane",
        "report-agent",
        "41",
        "--source",
        "claude",
        "--agent",
        "claude",
        "--state",
        "working",
    ]);
    assert_eq!(report_for(&foreign, Some(&marker)), None);
    assert!(!marker.exists());
}

fn perch_quote(word: &str) -> String {
    format!("'{}'", word.replace('\'', "'\"'\"'"))
}

fn sub_session_command(prefix: &str, program: &str, script: &str) -> String {
    let argv = [
        program,
        script,
        "--thread",
        "thread-2",
        "--permission",
        "auto_review",
        "--cwd",
        "/work/it's here",
        "--session-origin",
        "origin_1",
    ];
    format!("{prefix}{}", argv.map(perch_quote).join(" "))
}

#[test]
fn the_help_text_is_what_perch_reads_before_it_starts_a_sub_session() {
    let commands = help_for(&words(&["pane", "--help"])).unwrap();
    assert!(
        commands.lines().any(|line| line.starts_with("  split ")),
        "Perch 2.4.147 picks the first of split, new, create or open listed as a command"
    );
    let split = help_for(&words(&["pane", "split", "--help"])).unwrap();
    for needle in ["Usage:", "--cwd", "--command", "<PANE_ID>"] {
        assert!(split.contains(needle), "{needle}");
    }
    assert_eq!(help_for(&words(&["pane", "report-agent", "--help"])), None);
    assert_eq!(help_for(&call("idle", &[])), None);
}

#[test]
fn a_sub_session_starts_as_the_background_run_perch_uses_without_a_multiplexer() {
    let command = sub_session_command(
        "PERCH_CLI_SETTINGS_DIR='/data/perch settings/7' ",
        "/usr/local/bin/node",
        "/opt/perchai-cli/dist/perch.mjs",
    );
    let session = sub_session_for(&words(&[
        "pane",
        "split",
        "41",
        "--cwd",
        "/work/it's here",
        "--command",
        &command,
    ]))
    .unwrap();
    assert_eq!(
        session,
        SubSession {
            cwd: "/work/it's here".into(),
            environment: vec![(
                "PERCH_CLI_SETTINGS_DIR".into(),
                "/data/perch settings/7".into()
            )],
            program: "/usr/local/bin/node".into(),
            arguments: words(&[
                "/opt/perchai-cli/dist/perch.mjs",
                "run",
                "--thread",
                "thread-2",
                "--permission",
                "auto_review",
                "--cwd",
                "/work/it's here",
                "--session-origin",
                "origin_1",
            ]),
        }
    );
}

#[test]
fn a_command_that_is_not_a_perch_sub_session_is_not_started() {
    for command in [
        "'node' 'script.mjs' '--help'",
        "'node' 'script.mjs' '--thread' 't'",
        "'node' 'unterminated",
        "",
    ] {
        assert_eq!(
            sub_session_for(&words(&[
                "pane",
                "split",
                "41",
                "--cwd",
                "/work",
                "--command",
                command
            ])),
            None,
            "{command}"
        );
    }
    assert_eq!(
        sub_session_for(&words(&["pane", "split", "41", "--cwd", "/work"])),
        None
    );
}

#[test]
fn the_boot_idle_is_a_start_and_an_idle_after_work_is_a_finished_turn() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("turn-started");

    assert_eq!(
        report_for(&call("idle", &[]), Some(&marker)),
        Some(Report {
            event: "started",
            message: None
        }),
        "Perch 2.4.147 reports idle once at boot, before any turn"
    );
    assert!(!marker.exists());

    assert_eq!(
        report_for(&call("working", &[]), Some(&marker)),
        Some(Report {
            event: "working",
            message: None
        })
    );
    assert!(marker.exists());

    assert_eq!(
        report_for(&call("idle", &[]), Some(&marker)),
        Some(Report {
            event: "idle",
            message: None
        })
    );
    assert_eq!(
        report_for(&call("idle", &[]), None),
        Some(Report {
            event: "started",
            message: None
        }),
        "without a marker an idle can never be proven to follow work"
    );
}

#[test]
fn a_blocked_report_opens_the_turn_and_carries_its_message() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("turn-started");
    assert_eq!(
        report_for(
            &call("blocked", &["--message", "Waiting for your approval"]),
            Some(&marker)
        ),
        Some(Report {
            event: "blocked",
            message: Some("Waiting for your approval".into())
        })
    );
    assert!(marker.exists());
}

#[test]
fn a_release_an_unknown_state_and_the_resume_command_report_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("turn-started");
    let release: Vec<String> = [
        "pane",
        "release-agent",
        "41",
        "--source",
        "perch",
        "--agent",
        "perch",
        "--seq",
        "9",
    ]
    .map(str::to_owned)
    .into();
    assert_eq!(report_for(&release, Some(&marker)), None);
    assert_eq!(report_for(&call("thinking", &[]), Some(&marker)), None);

    let mut resume_only = call("idle", &[]);
    let state = resume_only.iter().position(|arg| arg == "--state").unwrap();
    resume_only.drain(state..state + 2);
    resume_only.extend(["--state", "working"].map(str::to_owned));
    assert_eq!(
        report_for(&resume_only, Some(&marker)),
        None,
        "arguments after -- are Perch's resume command, not a state"
    );
    assert!(!marker.exists());
}

#[test]
fn the_body_is_the_attention_payload() {
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body(&Report {
            event: "blocked",
            message: Some("Waiting for your \"answer\"".into())
        }))
        .unwrap(),
        serde_json::json!({
            "hook_event_name": "blocked",
            "message": "Waiting for your \"answer\""
        })
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body(&Report {
            event: "idle",
            message: None
        }))
        .unwrap(),
        serde_json::json!({ "hook_event_name": "idle" })
    );
}

#[test]
fn a_report_is_posted_to_the_nodes_attention_route() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let read = stream.read(&mut chunk).unwrap();
            request.extend_from_slice(&chunk[..read]);
            let text = String::from_utf8_lossy(&request);
            if read == 0 || text.ends_with("{\"hook_event_name\":\"working\"}") {
                break;
            }
        }
        stream
            .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
            .unwrap();
        String::from_utf8(request).unwrap()
    });

    post(port, "41", "{\"hook_event_name\":\"working\"}").unwrap();

    let request = server.join().unwrap();
    assert!(
        request.starts_with("POST /api/attention/41 HTTP/1.1\r\n"),
        "{request}"
    );
    assert!(
        request.contains("\r\nContent-Type: application/json\r\n"),
        "{request}"
    );
    assert!(request.contains("\r\nContent-Length: 29\r\n"), "{request}");
    assert!(request.ends_with("\r\n\r\n{\"hook_event_name\":\"working\"}"));
}

#[test]
fn a_session_that_is_not_a_node_id_is_never_posted() {
    for session in ["", "41/../x", "41?x=1", " 41"] {
        assert!(post(9, session, "{}").is_err(), "{session:?}");
    }
}

#[test]
fn the_wsl_script_names_the_same_route_states_and_marker() {
    assert!(WSL_SCRIPT.starts_with("#!/bin/sh\n"));
    assert!(!WSL_SCRIPT.contains('\r'));
    for needle in [
        "  split  Start a Perch sub-session for this node",
        SPLIT_HELP.trim_end(),
        "'run' '--thread' ",
        "report-agent",
        "--state",
        "--message",
        MARKER_ENV,
        "started",
        "/api/attention/$BUILDMESH_SESSION_ID",
        "$BUILDMESH_PORT",
        "hook_event_name",
    ] {
        assert!(WSL_SCRIPT.contains(needle), "{needle}");
    }
}
