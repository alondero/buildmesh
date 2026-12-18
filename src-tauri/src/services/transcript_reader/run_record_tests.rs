use super::super::TranscriptFormat;
use super::*;
use serde_json::json;
use std::io::Write;

fn write_temp(name: &str, body: &str) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(name);
    let mut file = std::fs::File::create(&path).unwrap();
    file.write_all(body.as_bytes()).unwrap();
    (dir, path)
}

#[test]
fn classifies_test_build_and_lint_commands_without_matching_prose() {
    for (command, expected) in [
        ("npm test", RunCommandKind::Test),
        ("npm run test:unit", RunCommandKind::Test),
        ("pnpm vitest run", RunCommandKind::Test),
        ("npx vitest run", RunCommandKind::Test),
        ("pytest -q", RunCommandKind::Test),
        ("python -m pytest -q", RunCommandKind::Test),
        ("cargo test --lib", RunCommandKind::Test),
        ("go test ./...", RunCommandKind::Test),
        ("dotnet test", RunCommandKind::Test),
        ("make test", RunCommandKind::Test),
        ("npm run verify", RunCommandKind::Test),
        ("powershell -Command \"npm test\"", RunCommandKind::Test),
        ("cmd /c npm test", RunCommandKind::Test),
        ("npm run build", RunCommandKind::Build),
        ("cargo build --release", RunCommandKind::Build),
        ("cargo check", RunCommandKind::Build),
        ("npx tsc --noEmit", RunCommandKind::Build),
        ("vite build", RunCommandKind::Build),
        ("go build ./cmd/app", RunCommandKind::Build),
        ("make", RunCommandKind::Build),
        ("npm run lint", RunCommandKind::Lint),
        ("npx eslint src", RunCommandKind::Lint),
        ("cargo clippy --all-targets", RunCommandKind::Lint),
        ("cargo fmt -- --check", RunCommandKind::Lint),
        ("go vet ./...", RunCommandKind::Lint),
        ("biome check .", RunCommandKind::Lint),
        ("git status", RunCommandKind::Other),
        ("cat tests/fixtures/a.json", RunCommandKind::Other),
        ("echo build", RunCommandKind::Other),
    ] {
        assert_eq!(classify_command(command), expected, "{command}");
    }
}

#[test]
fn compound_commands_take_the_strongest_verification_segment() {
    assert_eq!(
        classify_command("npm run build && npm test"),
        RunCommandKind::Test
    );
    assert_eq!(
        classify_command("npm run lint; npm run build"),
        RunCommandKind::Lint
    );
    assert_eq!(
        classify_command("cd app && npm run build"),
        RunCommandKind::Build
    );
}

#[test]
fn extracts_command_lines_from_common_tool_inputs() {
    assert_eq!(
        command_from_call("Bash", &json!({"command": "npm test"})),
        Some("npm test".to_string())
    );
    assert_eq!(
        command_from_call("shell", &json!({"command": ["bash", "-lc", "npm test"]})),
        Some("npm test".to_string())
    );
    assert_eq!(
        command_from_call("run_command", &json!({"line": "cargo build"})),
        Some("cargo build".to_string())
    );
    assert_eq!(
        command_from_call(
            "apply_patch",
            &json!("*** Begin Patch\n*** Update File: a.rs\n*** End Patch")
        ),
        None,
        "a patch body is not a command"
    );
    assert_eq!(
        command_from_call("Read", &json!({"file_path": "src/a.ts"})),
        None
    );
}

#[test]
fn outcomes_prefer_structured_exit_codes_then_recorded_flags_and_explicit_text() {
    assert_eq!(
        outcome_from_result(&json!({"exit_code": 0}), ""),
        ToolOutcome::new(Some(0), Some(true))
    );
    assert_eq!(
        outcome_from_result(&json!({"is_error": true}), "Exit code 2\nfailed"),
        ToolOutcome::new(Some(2), Some(false))
    );
    assert_eq!(
        outcome_from_text("Process exited with code 7", None),
        ToolOutcome::new(Some(7), Some(false))
    );
    assert_eq!(
        outcome_from_text(r#"{"ok":true,"stdout":"pass"}"#, None),
        ToolOutcome::new(None, Some(true))
    );
    let mixed = outcome_from_text(
        "the fixture prints\n  exit code 1\nbut the flag says no error",
        Some(false),
    );
    assert_eq!(mixed.exit_code, Some(1));
    assert_eq!(
        mixed.status(),
        RunCommandStatus::Failed,
        "an explicit non-zero exit code decides the outcome even when a boolean flag disagrees"
    );
    assert_eq!(
        outcome_from_text("ordinary output", None),
        ToolOutcome::default()
    );
}

#[test]
fn builder_correlates_results_to_commands_and_keeps_last_results_bounded() {
    let mut builder = RunRecordBuilder::new();
    builder.prompt("Fix the tests");
    builder.tool_call(Some("t1"), "Bash", &json!({"command": "npm test"}));
    builder.tool_call(Some("t2"), "Bash", &json!({"command": "cargo build"}));
    builder.tool_result("t1", ToolOutcome::new(Some(1), Some(false)));
    builder.tool_result("t2", ToolOutcome::new(None, Some(true)));
    builder.assistant_text("All tests pass.");
    let record = builder.finish();
    assert_eq!(record.prompts, vec!["Fix the tests"]);
    assert_eq!(record.commands.len(), 2);
    assert_eq!(record.commands[0].kind, RunCommandKind::Test);
    assert_eq!(record.commands[0].status, RunCommandStatus::Failed);
    assert_eq!(record.commands[0].exit_code, Some(1));
    assert_eq!(record.commands[1].kind, RunCommandKind::Build);
    assert_eq!(record.commands[1].status, RunCommandStatus::Succeeded);
    assert_eq!(record.final_message.as_deref(), Some("All tests pass."));
}

#[test]
fn builder_marks_omitted_earlier_prompts_and_commands() {
    let mut builder = RunRecordBuilder::new();
    for index in 0..(RUN_RECORD_PROMPTS + 2) {
        builder.prompt(&format!("prompt {index}"));
    }
    for index in 0..(RUN_RECORD_COMMANDS + 2) {
        if index == RUN_RECORD_COMMANDS + 1 {
            builder.tool_call(Some("last"), "Bash", &json!({"command": "npm test"}));
        } else {
            builder.tool_call(None, "Bash", &json!({"command": format!("echo {index}")}));
        }
    }
    builder.tool_result("last", ToolOutcome::new(Some(0), Some(true)));
    let record = builder.finish();
    assert!(record.truncated_prompts);
    assert!(record.truncated_commands);
    assert_eq!(
        record.prompts.first().map(String::as_str),
        Some("prompt 2"),
        "the newest prompts survive"
    );
    assert_eq!(
        record.commands.last().unwrap().status,
        RunCommandStatus::Succeeded,
        "a result for a retained command still correlates after trimming"
    );
}

#[test]
fn default_from_turns_collects_prompts_commands_and_final_message() {
    let turns = vec![
        Turn {
            role: "user".into(),
            text: "first".into(),
            tool_calls: vec![],
        },
        Turn {
            role: "assistant".into(),
            text: "working".into(),
            tool_calls: vec![super::super::types::ToolCall {
                name: "Bash".into(),
                input: json!({"command": "npm run lint"}),
            }],
        },
        Turn {
            role: "user".into(),
            text: "second".into(),
            tool_calls: vec![],
        },
        Turn {
            role: "assistant".into(),
            text: "done".into(),
            tool_calls: vec![],
        },
    ];
    let record = from_turns(turns, Some("done".into()));
    assert_eq!(record.prompts, vec!["first", "second"]);
    assert_eq!(record.commands.len(), 1);
    assert_eq!(record.commands[0].kind, RunCommandKind::Lint);
    assert_eq!(record.commands[0].status, RunCommandStatus::Unknown);
    assert_eq!(record.final_message.as_deref(), Some("done"));
}

#[test]
fn claude_code_correlates_bash_results_and_skips_non_commands() {
    let body = [
        r#"{"type":"user","message":{"role":"user","content":"Fix it"}}"#,
        r#"{"type":"assistant","message":{"id":"a1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"Exit code 1\nfailed","is_error":true}]}}"#,
        r#"{"type":"assistant","message":{"id":"a2","role":"assistant","content":[{"type":"tool_use","id":"t2","name":"Read","input":{"file_path":"src/a.ts"}}]}}"#,
        r#"{"type":"assistant","message":{"id":"a3","role":"assistant","content":[{"type":"text","text":"Fixed and green."}]}}"#,
    ]
    .join("\n");
    let (_dir, path) = write_temp("claude.jsonl", &body);
    let record = super::super::reader(TranscriptFormat::ClaudeCode)
        .run_record(&path, "s")
        .unwrap();
    assert_eq!(record.prompts, vec!["Fix it"]);
    assert_eq!(record.commands.len(), 1, "Read is not a shell command");
    assert_eq!(record.commands[0].command, "npm test");
    assert_eq!(record.commands[0].kind, RunCommandKind::Test);
    assert_eq!(record.commands[0].status, RunCommandStatus::Failed);
    assert_eq!(record.commands[0].exit_code, Some(1));
    assert_eq!(record.final_message.as_deref(), Some("Fixed and green."));
}

#[test]
fn codex_reads_shell_calls_and_records_exit_codes_from_result_text() {
    let body = [
        r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Run the suite"}]}}"#,
        r#"{"type":"event_msg","payload":{"type":"function_call","name":"shell","arguments":{"command":"npm run build"},"call_id":"c1"}}"#,
        r#"{"type":"event_msg","payload":{"type":"function_call_output","call_id":"c1","output":"Process exited with code 0"}}"#,
        r#"{"type":"event_msg","payload":{"type":"function_call","name":"shell","arguments":{"command":"npm test"},"call_id":"c2"}}"#,
        r#"{"type":"event_msg","payload":{"type":"function_call_output","call_id":"c2","output":"Process exited with code 3"}}"#,
        r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Build passed, tests failed."}]}}"#,
    ]
    .join("\n");
    let (_dir, path) = write_temp("codex.jsonl", &body);
    let record = super::super::reader(TranscriptFormat::Codex)
        .run_record(&path, "s")
        .unwrap();
    assert_eq!(record.prompts, vec!["Run the suite"]);
    assert_eq!(record.commands.len(), 2);
    assert_eq!(record.commands[0].kind, RunCommandKind::Build);
    assert_eq!(record.commands[0].status, RunCommandStatus::Succeeded);
    assert_eq!(record.commands[1].kind, RunCommandKind::Test);
    assert_eq!(record.commands[1].status, RunCommandStatus::Failed);
    assert_eq!(record.commands[1].exit_code, Some(3));
    assert_eq!(
        record.final_message.as_deref(),
        Some("Build passed, tests failed.")
    );
}

#[test]
fn cline_reads_inline_tool_use_and_result_blocks() {
    let body = r#"{"version":1,"messages":[
      {"id":"m1","role":"user","content":[{"type":"text","text":"<user_input mode=\"act\">Fix the test</user_input>"}]},
      {"id":"m2","role":"assistant","content":[
        {"type":"tool_use","id":"t1","name":"run_command","input":{"command":"npm test"}},
        {"type":"tool_result","tool_use_id":"t1","content":"test failed","is_error":true}
      ]},
      {"id":"m3","role":"assistant","content":[{"type":"text","text":"I fixed the test."}]}
    ]}"#;
    let (_dir, path) = write_temp("cline.json", body);
    let record = super::super::reader(TranscriptFormat::Cline)
        .run_record(&path, "s")
        .unwrap();
    assert_eq!(record.prompts, vec!["Fix the test"]);
    assert_eq!(record.commands.len(), 1);
    assert_eq!(record.commands[0].command, "npm test");
    assert_eq!(record.commands[0].status, RunCommandStatus::Failed);
    assert_eq!(record.final_message.as_deref(), Some("I fixed the test."));
}

#[test]
fn commandcode_reads_nested_tool_blocks() {
    let body = [
        r#"{"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"Verify it"}]}}"#,
        r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"exec","input":{"command":"cargo build"}}]}}"#,
        r#"{"type":"message","id":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"Exit code 0"}]}]}}"#,
        r#"{"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"text","text":"Built."}]}}"#,
    ]
    .join("\n");
    let (_dir, path) = write_temp("commandcode.jsonl", &body);
    let record = super::super::reader(TranscriptFormat::CommandCode)
        .run_record(&path, "s")
        .unwrap();
    assert_eq!(record.prompts, vec!["Verify it"]);
    assert_eq!(record.commands.len(), 1);
    assert_eq!(record.commands[0].kind, RunCommandKind::Build);
    assert_eq!(record.commands[0].status, RunCommandStatus::Succeeded);
    assert_eq!(record.commands[0].exit_code, Some(0));
    assert_eq!(record.final_message.as_deref(), Some("Built."));
}

#[test]
fn mcode_reads_tool_calls_and_tool_results() {
    let body = [
        r#"{"message_id":"u","turn_id":"t","message":{"role":"user","content":[{"type":"text","text":"Run lint"}]}}"#,
        r#"{"message_id":"a","turn_id":"t","message":{"role":"assistant","content":[{"type":"text","text":"Running lint."},{"type":"toolCall","id":"call_1","name":"bash","arguments":{"command":"npm run lint"}}]}}"#,
        r#"{"message_id":"r","turn_id":"t","message":{"role":"toolResult","toolCallId":"call_1","content":[{"type":"text","text":"exit code 0"}],"isError":false,"details":{}}}"#,
        r#"{"message_id":"z","turn_id":"t","message":{"role":"assistant","content":[{"type":"text","text":"Lint is clean."}]}}"#,
    ]
    .join("\n");
    let (_dir, path) = write_temp("mcode.jsonl", &body);
    let record = super::super::reader(TranscriptFormat::Mcode)
        .run_record(&path, "s")
        .unwrap();
    assert_eq!(record.prompts, vec!["Run lint"]);
    assert_eq!(record.commands.len(), 1);
    assert_eq!(record.commands[0].kind, RunCommandKind::Lint);
    assert_eq!(record.commands[0].status, RunCommandStatus::Succeeded);
    assert_eq!(record.commands[0].exit_code, Some(0));
    assert_eq!(record.final_message.as_deref(), Some("Lint is clean."));
}

#[test]
fn readers_without_structured_results_still_list_commands_with_unknown_status() {
    let body = r#"[
      {"id":"u1","variant":"user","content":"Run tests"},
      {"id":"ai-1","variant":"ai","content":"","isComplete":true,"blocks":[
        {"type":"tool","toolName":"run_terminal_command","input":{"command":"npm test"},"output":"ok"},
        {"type":"text","content":"Tests pass.","textType":"text"}
      ]}
    ]"#;
    let (_dir, path) = write_temp("freebuff.json", body);
    let record = super::super::reader(TranscriptFormat::Freebuff)
        .run_record(&path, "s")
        .unwrap();
    assert_eq!(record.prompts, vec!["Run tests"]);
    assert_eq!(record.commands.len(), 1);
    assert_eq!(record.commands[0].status, RunCommandStatus::Unknown);
    assert_eq!(record.final_message.as_deref(), Some("Tests pass."));
}
