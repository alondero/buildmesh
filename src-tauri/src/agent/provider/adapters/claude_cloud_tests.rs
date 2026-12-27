use super::*;
use crate::agent::capabilities::ResolvedAgentConfig;
use crate::agent::launch::SessionIdModeRef;
use crate::agent::spawn::ResumeCause;

const ID: &str = "session_01AbCdEfGhJkLmNpQrStUvWx";

fn launch(session: SessionIdModeRef<'_>, prefill: Option<&str>) -> PreparedHarnessLaunch {
    let config = ResolvedAgentConfig::default();
    CLAUDE_CLOUD.prepare_launch(HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform: Platform::Linux,
        runtime: EnvType::Windows,
        session,
        config: &config,
        prefill,
        sandbox: false,
    })
}

fn cloud_args(prepared: &PreparedHarnessLaunch) -> Vec<&str> {
    prepared
        .recipe
        .base_args
        .iter()
        .map(String::as_str)
        .filter(|arg| arg.starts_with("--cloud"))
        .collect()
}

#[test]
fn a_new_node_passes_its_task_as_one_argument() {
    let prepared = launch(SessionIdModeRef::Assign("local"), Some("-fix the bug"));
    assert_eq!(cloud_args(&prepared), ["--cloud=-fix the bug"]);
    assert!(!prepared
        .recipe
        .base_args
        .iter()
        .any(|arg| arg == "--session-id"));
}

#[test]
fn a_blank_task_is_never_sent_as_a_description() {
    for blank in [None, Some(""), Some(" \r\n ")] {
        let prepared = launch(SessionIdModeRef::Assign("local"), blank);
        assert_eq!(cloud_args(&prepared), ["--cloud"], "{blank:?}");
    }
    assert!(CLAUDE_CLOUD.descriptor().requires_initial_prompt);
}

#[test]
fn reopening_attaches_to_the_same_session_and_never_starts_another() {
    let prepared = launch(
        SessionIdModeRef::Resume {
            id: ID,
            cause: ResumeCause::Explicit,
        },
        Some("one more thing"),
    );
    assert_eq!(cloud_args(&prepared), [format!("--cloud={ID}")]);
    assert!(!prepared
        .recipe
        .base_args
        .iter()
        .any(|arg| arg == "--resume"));
}

#[test]
fn provider_routes_and_api_keys_never_reach_a_cloud_launch() {
    let prepared = launch(SessionIdModeRef::Assign("local"), None);
    for key in [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
    ] {
        assert!(prepared
            .environment
            .env_remove
            .iter()
            .any(|name| name == key));
    }
}

#[test]
fn the_harness_is_remote_so_it_has_no_local_evidence_and_suspends_on_exit() {
    let descriptor = CLAUDE_CLOUD.descriptor();
    assert!(descriptor.remote_session);
    assert!(descriptor.suspends_on_exit());
    assert!(!descriptor.supports_result_file_handoff());
}
