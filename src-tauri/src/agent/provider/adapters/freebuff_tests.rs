use super::*;
use crate::agent::capabilities::ResolvedAgentConfig;
use crate::agent::launch::{HarnessLaunchInput, SessionIdModeRef};
use crate::agent::provider::{SessionPreparation, WindowsShell};

#[test]
fn id_and_ui_metadata() {
    assert_eq!(FREEBUFF.id(), "freebuff");
    let ui = FREEBUFF.ui();
    assert_eq!(ui.label, "Freebuff");
    assert_eq!(ui.color, "#f97316");
    assert_eq!(ui.icon, "F");
}

#[test]
fn spawn_recipe_direct_on_macos_and_linux() {
    for platform in [Platform::Linux, Platform::Macos] {
        let recipe = FREEBUFF.spawn_recipe(platform, EnvType::Windows);
        assert_eq!(recipe.binary, "freebuff");
        assert!(recipe.base_args.is_empty());
        assert!(
            matches!(recipe.windows_shell, WindowsShell::Direct),
            "{platform:?} must use WindowsShell::Direct — got {:?}",
            recipe.windows_shell
        );
    }
}

#[test]
fn spawn_recipe_cmd_on_windows_native() {
    let recipe = FREEBUFF.spawn_recipe(Platform::Windows, EnvType::Windows);
    assert_eq!(recipe.binary, "freebuff");
    assert!(recipe.base_args.is_empty());
    assert!(
        matches!(recipe.windows_shell, WindowsShell::Cmd),
        "Windows must use WindowsShell::Cmd for the .cmd shim — got {:?}",
        recipe.windows_shell
    );
}

#[test]
fn spawn_recipe_on_windows_host_with_wsl_runtime() {
    let recipe = FREEBUFF.spawn_recipe(Platform::Windows, EnvType::Wsl);
    assert_eq!(recipe.binary, "freebuff");
    // Windows platform emits WindowsShell::Cmd in adapter, runtime wrapping
    // by spawn_environment handles wsl.exe redirection.
    assert!(matches!(recipe.windows_shell, WindowsShell::Cmd));
}

#[test]
fn available_on_all_three_platforms() {
    let platforms = FREEBUFF.descriptor().available_on;
    assert_eq!(platforms.len(), 3);
    assert!(platforms.contains(&Platform::Windows));
    assert!(platforms.contains(&Platform::Linux));
    assert!(platforms.contains(&Platform::Macos));
}

fn no_config() -> ResolvedAgentConfig {
    ResolvedAgentConfig {
        model: None,
        effort: None,
        extra_args: None,
        permission_mode: None,
        agent: None,
        display_mode: None,
    }
}

fn launch_args(session: SessionIdModeRef<'_>, config: &ResolvedAgentConfig) -> Vec<String> {
    FREEBUFF
        .prepare_launch(HarnessLaunchInput {
            routing: None,
            node_id: None,
            platform: Platform::Windows,
            runtime: EnvType::Windows,
            session,
            config,
            prefill: Some("start work"),
            sandbox: false,
        })
        .recipe
        .base_args
}

#[test]
fn a_fresh_launch_lets_freebuff_name_its_own_chat() {
    assert!(FREEBUFF.self_assigns_session_id());
    assert!(
        !FREEBUFF.captures_session_id_from_pty(),
        "Freebuff chat ids are folder names, not UUIDs on the terminal"
    );
    assert!(
        launch_args(SessionIdModeRef::None, &no_config()).is_empty(),
        "a fresh launch must not name a chat Freebuff has never created"
    );
}

#[test]
fn a_resume_continues_the_captured_chat() {
    let config = no_config();
    let args = launch_args(
        SessionIdModeRef::Resume {
            id: "2026-12-15T10-00-00.000Z",
            cause: crate::agent::spawn::ResumeCause::Explicit,
        },
        &config,
    );
    assert_eq!(args, vec!["--continue", "2026-12-15T10-00-00.000Z"]);
}

#[test]
fn a_person_types_every_prompt() {
    let caps = crate::agent::capabilities::capabilities_for(&FREEBUFF);
    assert!(!caps.supports_prefill);
    assert!(
        !caps.accepts_initial_prompt,
        "Freebuff's terms require a person to submit each request"
    );
    assert!(
        !FREEBUFF.descriptor().accepts_initial_prompt(),
        "the spawn and node-create gates read the descriptor"
    );
    assert!(!caps.supports_result_file_handoff);
}

#[test]
fn freebuff_is_launched_with_its_own_model_and_settings() {
    let caps = crate::agent::capabilities::capabilities_for(&FREEBUFF);
    assert!(!caps.supports_model_override);
    assert!(!caps.supports_effort_override);
    assert!(
        !caps.supports_model_effort_discovery,
        "the model list is Freebuff's own /model picker"
    );
    assert!(FREEBUFF.model_catalog_fetcher().is_none());
    assert_eq!(
        caps.effort_control,
        crate::agent::capabilities::EffortControlKind::None
    );
    assert!(caps.supports_extra_args);
    assert!(caps.supports_resume);
    assert!(
        !caps.auto_resume_on_startup,
        "a person starts every Freebuff session, including a resume after a restart"
    );
}

#[test]
fn a_launch_leaves_freebuffs_config_alone() {
    let resolved = crate::env::ResolvedPath {
        host_path: r"F:\src\repo".into(),
        spawn_path: r"F:\src\repo".into(),
        raw_path: r"F:\src\repo".into(),
        env_type: EnvType::Windows,
    };
    let config = ResolvedAgentConfig {
        model: Some("m-0123456789abcdef".into()),
        effort: Some("high".into()),
        ..no_config()
    };
    for session in [
        SessionIdModeRef::None,
        SessionIdModeRef::Resume {
            id: "sess-1",
            cause: crate::agent::spawn::ResumeCause::Explicit,
        },
    ] {
        assert_eq!(
            FREEBUFF.prepare_session(SessionPreparation {
                resolved: &resolved,
                executable: None,
                node_id: 7,
                session,
                config: &config,
                sandbox: false,
            }),
            Ok(None)
        );
    }
    assert!(
        FREEBUFF.launch_environment(&resolved, 7).is_empty(),
        "FREEBUFF_CONFIG_DIR must never point Freebuff at a copied config"
    );
    assert_eq!(
        launch_args(SessionIdModeRef::None, &config),
        Vec::<String>::new(),
        "no model or effort travels on the command line either"
    );
}

#[test]
fn circuits_do_not_observe_freebuff_turns() {
    let caps = crate::agent::capabilities::capabilities_for(&FREEBUFF);
    assert!(!caps.supports_native_turn_pull);
    assert!(!caps.requires_attention_hook);
    assert!(!caps.supports_passive_turn_watcher);
    assert!(
        crate::circuit::compatibility::reviewer_harness_reason("freebuff").is_some(),
        "Freebuff cannot review: a Circuit would submit prompts without a person"
    );
    assert!(
        caps.produces_readable_transcript,
        "the node transcript is still read from Freebuff's own chat store"
    );
}

fn chat_file(store: &std::path::Path, chat: &str, name: &str) -> std::path::PathBuf {
    store
        .join("projects")
        .join("repo")
        .join("chats")
        .join(chat)
        .join(name)
}

fn write_chat_file(store: &std::path::Path, chat: &str, name: &str) {
    let path = chat_file(store, chat, name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, "[]").unwrap();
}

const LAUNCH_MS: i64 = 1_797_000_000_000;

fn chat_name(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap()
        .format("%Y-%m-%dT%H-%M-%S%.3fZ")
        .to_string()
}

#[test]
fn chat_folder_names_parse_as_their_start_time() {
    assert_eq!(
        super::chat_started_at_ms("2026-11-28T14-57-23.796Z"),
        Some(1_795_877_843_796)
    );
    assert_eq!(
        super::chat_started_at_ms(&chat_name(LAUNCH_MS)),
        Some(LAUNCH_MS)
    );
    assert_eq!(
        super::chat_started_at_ms("4598ff94-e138-4118-b397-9e57b894c5cc"),
        None
    );
    assert_eq!(super::chat_started_at_ms(""), None);
}

#[test]
fn a_chat_is_claimed_once_freebuff_saved_state_in_it() {
    let temp = tempfile::tempdir().unwrap();
    let ours = chat_name(LAUNCH_MS + 500);
    write_chat_file(temp.path(), &ours, "log.jsonl");
    write_chat_file(
        temp.path(),
        "4598ff94-e138-4118-b397-9e57b894c5cc",
        "chat-messages.json",
    );
    assert_eq!(super::find_chat(temp.path(), "repo", LAUNCH_MS, true), None);

    write_chat_file(temp.path(), &ours, "chat-messages.json");
    assert_eq!(
        super::find_chat(temp.path(), "repo", LAUNCH_MS, true),
        Some(ours)
    );
    assert_eq!(
        super::find_chat(temp.path(), "missing", LAUNCH_MS, true),
        None
    );
}

#[test]
fn the_first_chat_freebuff_started_after_the_launch_becomes_the_session() {
    let temp = tempfile::tempdir().unwrap();
    let before = chat_name(LAUNCH_MS - 600_000);
    let ours = chat_name(LAUNCH_MS + 3_000);
    let later = chat_name(LAUNCH_MS + 60_000);
    write_chat_file(temp.path(), &before, "chat-messages.json");
    write_chat_file(temp.path(), &ours, "run-state.json");
    write_chat_file(temp.path(), &later, "chat-messages.json");

    assert_eq!(
        super::find_chat(temp.path(), "repo", LAUNCH_MS, true),
        Some(ours)
    );
}

#[test]
fn a_node_never_takes_the_chat_of_a_node_launched_after_it() {
    let temp = tempfile::tempdir().unwrap();
    let first_launch = LAUNCH_MS;
    let second_launch = LAUNCH_MS + 120_000;
    let first_chat = chat_name(first_launch + 1_500);
    let second_chat = chat_name(second_launch + 1_500);
    write_chat_file(temp.path(), &first_chat, "log.jsonl");
    write_chat_file(temp.path(), &second_chat, "log.jsonl");
    write_chat_file(temp.path(), &second_chat, "chat-messages.json");

    assert_eq!(
        super::find_chat(temp.path(), "repo", first_launch, true),
        None,
        "the first node's own chat has no saved state yet"
    );
    assert_eq!(
        super::find_chat(temp.path(), "repo", second_launch, true),
        Some(second_chat)
    );
}

#[test]
fn two_launches_in_one_project_while_freebuff_starts_claim_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let first_launch = LAUNCH_MS;
    let second_launch = LAUNCH_MS + 3_000;
    write_chat_file(
        temp.path(),
        &chat_name(first_launch + 4_000),
        "chat-messages.json",
    );
    write_chat_file(
        temp.path(),
        &chat_name(second_launch + 4_000),
        "chat-messages.json",
    );

    assert_eq!(
        super::find_chat(temp.path(), "repo", first_launch, true),
        None
    );
    assert_eq!(
        super::find_chat(temp.path(), "repo", second_launch, true),
        None,
        "the second node must not take the chat the first node's CLI started"
    );
}

#[test]
fn a_chat_started_long_after_the_launch_is_not_the_launch_chat() {
    let temp = tempfile::tempdir().unwrap();
    write_chat_file(
        temp.path(),
        &chat_name(LAUNCH_MS + 10 * 60_000),
        "chat-messages.json",
    );
    assert_eq!(super::find_chat(temp.path(), "repo", LAUNCH_MS, true), None);
}

#[test]
fn a_node_without_a_recorded_launch_time_is_never_bound() {
    let temp = tempfile::tempdir().unwrap();
    write_chat_file(
        temp.path(),
        &chat_name(LAUNCH_MS + 3_000),
        "chat-messages.json",
    );
    assert_eq!(
        super::find_chat(temp.path(), "repo", LAUNCH_MS, false),
        None
    );
}

#[test]
fn freebuff_never_reads_the_legacy_private_store() {
    let source = include_str!("freebuff.rs");
    for legacy in ["freebuff-settings", "app_data_dir", "fn launch_environment"] {
        assert!(
            !source.contains(legacy),
            "the adapter must not reach the per-node config copies: found {legacy:?}"
        );
    }
}

#[test]
fn capture_and_recovery_only_read_the_chat_store() {
    let temp = tempfile::tempdir().unwrap();
    let ours = chat_name(LAUNCH_MS + 3_000);
    write_chat_file(temp.path(), &ours, "chat-messages.json");
    let before = snapshot(temp.path());

    let _ = super::find_chat(temp.path(), "repo", LAUNCH_MS, true);
    let _ = super::find_chat(temp.path(), "repo", LAUNCH_MS, false);
    let _ = super::chat_messages_in(temp.path(), "repo", &ours);

    assert_eq!(snapshot(temp.path()), before);
}

type StoreSnapshot = Vec<(std::path::PathBuf, Option<(std::time::SystemTime, Vec<u8>)>)>;

fn snapshot(root: &std::path::Path) -> StoreSnapshot {
    let mut entries = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(dir).unwrap().filter_map(Result::ok) {
            let meta = entry.metadata().unwrap();
            let file = if meta.is_dir() {
                pending.push(entry.path());
                None
            } else {
                Some((
                    meta.modified().unwrap(),
                    std::fs::read(entry.path()).unwrap(),
                ))
            };
            entries.push((entry.path(), file));
        }
    }
    entries.sort();
    entries
}

#[test]
fn the_transcript_is_the_session_chat_in_freebuffs_store() {
    let temp = tempfile::tempdir().unwrap();
    assert_eq!(super::chat_messages_in(temp.path(), "repo", "sess-1"), None);
    write_chat_file(temp.path(), "sess-1", "chat-messages.json");
    assert_eq!(
        super::chat_messages_in(temp.path(), "repo", "sess-1"),
        Some(chat_file(temp.path(), "sess-1", "chat-messages.json"))
    );
    assert_eq!(super::chat_messages_in(temp.path(), "repo", ".."), None);
    assert_eq!(super::chat_messages_in(temp.path(), "repo", "a/b"), None);
}

#[test]
fn project_name_reads_both_path_separators() {
    assert_eq!(super::project_name(r"F:\src\repo"), Some("repo".into()));
    assert_eq!(super::project_name("/home/u/repo/"), Some("repo".into()));
    assert_eq!(super::project_name(""), None);
}
