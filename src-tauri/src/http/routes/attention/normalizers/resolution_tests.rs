use super::*;
#[test]
fn unknown_node_provider_reaches_the_unavailable_strategy() {
    for selected in ["unknown-harness", "unknown-harness:model-account", ""] {
        let provider = provider_for_selection(selected, |_| None);
        let result = normalize(
            Some(&serde_json::json!({"hook_event_name":"Stop"})),
            &provider,
            |_| panic!("unknown provider must not reconcile"),
        );
        assert_eq!(
            result.classified.detail.kind,
            Some(crate::agent::session_lifecycle::LifecycleKind::SignalUnavailable)
        );
    }
}

#[test]
fn commandcode_stop_is_completion_and_native_receipt() {
    let result = normalize(
        Some(&serde_json::json!({
            "hook_event_name":"Stop",
            "session_id":"7fe151d9-0bad-4db9-a47b-e4ea2712402a",
            "transcript_path":"C:/Users/example/.commandcode/projects/project/session.jsonl",
            "cwd":"F:/src/project",
            "permission_mode":"default",
            "stop_hook_active":false
        })),
        "commandcode",
        |_| None,
    );
    assert_eq!(
        result.classified.detail.kind,
        Some(crate::agent::session_lifecycle::LifecycleKind::TurnCompleted)
    );
    let hook = result
        .native_hook
        .expect("Command Code Stop must produce a Circuit native receipt");
    assert_eq!(hook.event, "Stop");
    assert_eq!(
        hook.session_id.as_deref(),
        Some("7fe151d9-0bad-4db9-a47b-e4ea2712402a")
    );
}

#[test]
fn known_profile_and_composite_options_use_their_actual_harness() {
    assert_eq!(
        provider_for_selection("claude:minimax", |_| None),
        "anthropic"
    );
    assert_eq!(
        provider_for_selection("codex:model-account", |_| None),
        "codex"
    );
    assert_eq!(
        provider_for_selection("custom", |id| {
            assert_eq!(id, "custom");
            Some("grok".into())
        }),
        "grok"
    );
    assert_eq!(
        provider_for_selection("custom", |_| Some("unknown-executor".into())),
        "unknown-executor"
    );
}
