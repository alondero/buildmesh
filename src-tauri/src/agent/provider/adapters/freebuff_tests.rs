use super::*;
use crate::agent::capabilities::ResolvedAgentConfig;
use crate::agent::launch::{HarnessLaunchInput, SessionIdModeRef};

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

#[test]
fn does_not_self_assign_session_id() {
    // Must be false so Buildmesh generates the session UUID on fresh spawn.
    assert!(!FREEBUFF.self_assigns_session_id());
}

#[test]
fn session_assign_args_format() {
    let args = FREEBUFF.session_assign_args("sess-1234");
    assert_eq!(args, vec!["--continue", "sess-1234"]);
}

#[test]
fn resume_args_format() {
    let args = FREEBUFF.resume_args("sess-1234");
    assert_eq!(args, vec!["--continue", "sess-1234"]);
}

#[test]
fn initial_prompt_is_typed_not_prefilled() {
    assert!(!FREEBUFF.descriptor().supports_prefill);
    assert!(FREEBUFF.descriptor().accepts_initial_prompt());
}

#[test]
fn capabilities_descriptor_shape() {
    let caps = crate::agent::capabilities::capabilities_for(&FREEBUFF);
    assert_eq!(caps.harness_id, "freebuff");
    assert!(caps.supports_resume);
    assert!(caps.auto_resume_on_startup);
    assert!(!caps.supports_prefill);
    assert!(caps.accepts_initial_prompt);
    assert!(caps.supports_extra_args);
    assert!(caps.supports_model_override);
    assert!(caps.supports_effort_override);
    assert!(!caps.requires_attention_hook);
    assert!(caps.produces_readable_transcript);
    assert!(!caps.is_plain_terminal);
    assert_eq!(
        caps.effort_control,
        crate::agent::capabilities::EffortControlKind::Closed {
            allowed: crate::agent::capabilities::FREEBUFF_EFFORT_ALLOWED
                .iter()
                .map(|level| level.to_string())
                .collect(),
        }
    );
}

#[test]
fn model_and_effort_never_reach_argv() {
    let config = ResolvedAgentConfig {
        model: Some("z-ai/glm-5.3-flash".into()),
        effort: Some("low".into()),
        extra_args: None,
        permission_mode: None,
        agent: None,
    };
    let prepared = FREEBUFF.prepare_launch(HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform: Platform::Windows,
        runtime: EnvType::Windows,
        session: SessionIdModeRef::Assign("fresh-uuid-101"),
        config: &config,
        prefill: None,
        sandbox: false,
    });
    assert_eq!(
        prepared.recipe.base_args,
        vec!["--continue", "fresh-uuid-101"],
        "Freebuff has no model/effort flags; the pick travels in settings.json"
    );
}

#[test]
fn model_override_rejects_flags_and_newlines() {
    assert!(FREEBUFF
        .validate_model_override("deepseek/deepseek-v4-flash")
        .is_ok());
    assert!(FREEBUFF.validate_model_override("").is_err());
    assert!(FREEBUFF.validate_model_override("--model").is_err());
    assert!(FREEBUFF.validate_model_override("glm\nflash").is_err());
}

#[test]
fn seeded_settings_merge_the_pick_and_preserve_user_preferences() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let generated = temp.path().join("generated");
    std::fs::create_dir_all(&canonical).unwrap();
    std::fs::write(
        canonical.join("settings.json"),
        r#"{"mode":"DEFAULT","adsEnabled":true,"freebuffModel":"deepseek/deepseek-v4-flash","freebuffModelKey":"m-8db1ccbba6","freebuffReasoningEfforts":{"deepseek/deepseek-v4-flash":"high"}}"#,
    )
    .unwrap();
    std::fs::write(
        canonical.join("credentials.json"),
        r#"{"default":{"authToken":"t"}}"#,
    )
    .unwrap();
    std::fs::write(canonical.join("device-key.json"), r#"{"key":"k"}"#).unwrap();

    super::prepare_settings_dir(
        &generated,
        Some(&canonical),
        Some("z-ai/glm-5.3-flash"),
        Some("low"),
    )
    .unwrap();

    let settings: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(generated.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(settings["mode"], "DEFAULT");
    assert_eq!(settings["adsEnabled"], true);
    assert_eq!(settings["freebuffModel"], "z-ai/glm-5.3-flash");
    assert_eq!(
        settings["freebuffReasoningEfforts"]["z-ai/glm-5.3-flash"],
        "low"
    );
    assert_eq!(
        settings["freebuffReasoningEfforts"]["deepseek/deepseek-v4-flash"], "high",
        "a per-model effort map from the user's settings must survive the merge"
    );
    assert!(
        settings.get("freebuffModelKey").is_none(),
        "a stale catalog-row key must not outlive an explicit model id"
    );
    assert!(generated.join("credentials.json").is_file());
    assert!(generated.join("device-key.json").is_file());

    super::prepare_settings_dir(&generated, Some(&canonical), None, None).unwrap();
    let cleared: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(generated.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(
        cleared["freebuffModel"], "deepseek/deepseek-v4-flash",
        "clearing the override must fall back to the user's own pick, not keep the last seeded model"
    );
    assert!(
        cleared["freebuffReasoningEfforts"]
            .get("z-ai/glm-5.3-flash")
            .is_none(),
        "the seeded effort entry must not outlive the override"
    );
}

#[test]
fn catalog_key_model_seeds_the_key_and_catalog_effort_not_the_legacy_id() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let generated = temp.path().join("generated");
    std::fs::create_dir_all(&canonical).unwrap();
    std::fs::write(
        canonical.join("settings.json"),
        r#"{"freebuffModel":"deepseek/deepseek-v4-flash","freebuffModelKey":"m-1111111111","freebuffReasoningEfforts":{"deepseek/deepseek-v4-flash":"high"}}"#,
    )
    .unwrap();

    super::prepare_settings_dir(
        &generated,
        Some(&canonical),
        Some("m-abcdef0123"),
        Some("low"),
    )
    .unwrap();

    let settings: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(generated.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(settings["freebuffModelKey"], "m-abcdef0123");
    assert_eq!(
        settings["freebuffModel"], "deepseek/deepseek-v4-flash",
        "a catalog pick must not overwrite the legacy id; catalog mode reads the key"
    );
    assert_eq!(
        settings["freebuffCatalogReasoningEfforts"]["m-abcdef0123"], "low",
        "effort for a catalog pick belongs in the catalog-keyed map the CLI reads"
    );
    assert!(
        settings["freebuffReasoningEfforts"]
            .get("m-abcdef0123")
            .is_none(),
        "the by-id effort map would be dropped by the CLI parser for a key"
    );
}

#[test]
fn effort_only_override_uses_the_canonical_catalog_key_when_no_model_is_copied() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let generated = temp.path().join("generated");
    std::fs::create_dir_all(&canonical).unwrap();
    std::fs::write(
        canonical.join("settings.json"),
        r#"{"freebuffModelKey":"m-abcdef0123"}"#,
    )
    .unwrap();

    super::prepare_settings_dir(&generated, Some(&canonical), None, Some("high")).unwrap();

    let settings: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(generated.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(settings["freebuffModelKey"], "m-abcdef0123");
    assert_eq!(
        settings["freebuffCatalogReasoningEfforts"]["m-abcdef0123"], "high",
        "an effort-only override must land where catalog mode looks it up"
    );
    assert!(settings.get("freebuffModel").is_none());
}

#[test]
fn effort_only_override_prefers_the_canonical_key_over_the_stale_legacy_id() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let generated = temp.path().join("generated");
    std::fs::create_dir_all(&canonical).unwrap();
    std::fs::write(
        canonical.join("settings.json"),
        r#"{"freebuffModel":"deepseek/deepseek-v4-flash","freebuffModelKey":"m-abcdef0123"}"#,
    )
    .unwrap();

    super::prepare_settings_dir(&generated, Some(&canonical), None, Some("high")).unwrap();

    let settings: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(generated.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(
        settings["freebuffCatalogReasoningEfforts"]["m-abcdef0123"], "high",
        "catalog mode resolves the model by key, so the effort must be catalog-keyed"
    );
    assert!(
        settings
            .get("freebuffReasoningEfforts")
            .and_then(|map| map.get("deepseek/deepseek-v4-flash"))
            .is_none(),
        "the stale legacy id must not receive the effort over the saved key"
    );
}

#[test]
fn clearing_an_override_drops_the_seeded_pick_without_canonical_settings() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    std::fs::create_dir_all(&canonical).unwrap();

    for (label, canonical) in [
        ("existing canonical directory", Some(&canonical)),
        ("missing canonical directory", None),
    ] {
        let generated = temp.path().join(label.replace(' ', "_"));
        super::prepare_settings_dir(
            &generated,
            canonical.map(|dir| dir.as_path()),
            Some("z-ai/glm-5.3-flash"),
            Some("low"),
        )
        .unwrap();
        super::prepare_settings_dir(&generated, canonical.map(|dir| dir.as_path()), None, None)
            .unwrap();

        let cleared: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(generated.join("settings.json")).unwrap(),
        )
        .unwrap();
        assert!(
            cleared.get("freebuffModel").is_none(),
            "{label}: clearing the override must not resurrect the seeded model"
        );
        assert!(
            cleared.get("freebuffReasoningEfforts").is_none(),
            "{label}: the seeded effort must not survive clearing the override"
        );
    }
}

#[test]
fn unreadable_canonical_settings_surface_the_io_error() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let generated = temp.path().join("generated");
    std::fs::create_dir_all(canonical.join("settings.json")).unwrap();

    let error = super::prepare_settings_dir(&generated, Some(&canonical), None, None)
        .expect_err("a canonical settings.json that cannot be read must not be swallowed");
    assert_ne!(error.kind(), std::io::ErrorKind::NotFound);
}

#[test]
fn effort_seeds_against_the_copied_model_when_only_effort_is_overridden() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let generated = temp.path().join("generated");
    std::fs::create_dir_all(&canonical).unwrap();
    std::fs::write(
        canonical.join("settings.json"),
        r#"{"freebuffModel":"z-ai/glm-5.3-flash"}"#,
    )
    .unwrap();

    super::prepare_settings_dir(&generated, Some(&canonical), None, Some("high")).unwrap();

    let settings: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(generated.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(settings["freebuffModel"], "z-ai/glm-5.3-flash");
    assert_eq!(
        settings["freebuffReasoningEfforts"]["z-ai/glm-5.3-flash"],
        "high"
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

fn save_chat(store: &std::path::Path, chat: &str, body: &str, saved_secs: u64) {
    let messages = chat_file(store, chat, "chat-messages.json");
    std::fs::create_dir_all(messages.parent().unwrap()).unwrap();
    std::fs::write(&messages, body).unwrap();
    std::fs::write(chat_file(store, chat, "run-state.json"), "{}").unwrap();
    let saved = std::time::UNIX_EPOCH + std::time::Duration::from_secs(saved_secs);
    for name in ["chat-messages.json", "run-state.json"] {
        std::fs::File::options()
            .write(true)
            .open(chat_file(store, chat, name))
            .unwrap()
            .set_modified(saved)
            .unwrap();
    }
}

#[test]
fn fresh_spawn_seeds_an_empty_chat_named_by_the_session_id() {
    let temp = tempfile::tempdir().unwrap();
    save_chat(
        temp.path(),
        "2026-02-02T00-00-00.000Z",
        "[1]",
        1_800_000_000,
    );

    super::bind_chat(
        temp.path(),
        None,
        "repo",
        super::ChatBinding::Fresh("sess-1"),
    )
    .unwrap();

    let seeded = chat_file(temp.path(), "sess-1", "chat-messages.json");
    assert_eq!(
        std::fs::read_to_string(&seeded).unwrap(),
        "[]",
        "Freebuff 0.2.38 adopts --continue <id> only when the chat folder holds a message list"
    );
    assert!(
        !chat_file(temp.path(), "sess-1", "run-state.json").exists(),
        "a fresh node must not inherit another chat's run state"
    );
    let seeded_at = std::fs::metadata(&seeded).unwrap().modified().unwrap();
    let existing_at = std::fs::metadata(chat_file(
        temp.path(),
        "2026-02-02T00-00-00.000Z",
        "chat-messages.json",
    ))
    .unwrap()
    .modified()
    .unwrap();
    assert!(
        seeded_at < existing_at,
        "an unused seed must not become the folder's most recent chat"
    );
}

#[test]
fn binding_never_overwrites_a_chat_that_already_has_state() {
    let temp = tempfile::tempdir().unwrap();
    save_chat(temp.path(), "sess-1", "[\"kept\"]", 1_800_000_000);

    for binding in [
        super::ChatBinding::Fresh("sess-1"),
        super::ChatBinding::Resume("sess-1"),
    ] {
        super::bind_chat(temp.path(), None, "repo", binding).unwrap();
        assert_eq!(
            std::fs::read_to_string(chat_file(temp.path(), "sess-1", "chat-messages.json"))
                .unwrap(),
            "[\"kept\"]"
        );
    }
}

#[test]
fn resume_of_an_unbound_node_adopts_the_most_recently_saved_chat() {
    let temp = tempfile::tempdir().unwrap();
    save_chat(
        temp.path(),
        "2026-01-01T00-00-00.000Z",
        "[\"newer\"]",
        1_800_000_500,
    );
    save_chat(
        temp.path(),
        "2026-02-02T00-00-00.000Z",
        "[\"older\"]",
        1_800_000_000,
    );

    super::bind_chat(
        temp.path(),
        None,
        "repo",
        super::ChatBinding::Resume("sess-9"),
    )
    .unwrap();

    assert_eq!(
        std::fs::read_to_string(chat_file(temp.path(), "sess-9", "chat-messages.json")).unwrap(),
        "[\"newer\"]",
        "the save time decides, as it does for Freebuff's own fallback, not the folder name"
    );
    assert!(chat_file(temp.path(), "sess-9", "run-state.json").is_file());
}

#[test]
fn resume_with_no_stored_chat_seeds_an_empty_one() {
    let temp = tempfile::tempdir().unwrap();

    super::bind_chat(
        temp.path(),
        None,
        "repo",
        super::ChatBinding::Resume("sess-9"),
    )
    .unwrap();

    assert_eq!(
        std::fs::read_to_string(chat_file(temp.path(), "sess-9", "chat-messages.json")).unwrap(),
        "[]"
    );
}

#[test]
fn resume_into_a_new_node_directory_adopts_the_chat_from_the_user_store() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let generated = temp.path().join("generated");
    save_chat(
        &canonical,
        "2026-01-01T00-00-00.000Z",
        "[\"older\"]",
        1_800_000_000,
    );
    save_chat(
        &canonical,
        "2026-02-02T00-00-00.000Z",
        "[\"newer\"]",
        1_800_000_500,
    );

    super::bind_chat(
        &generated,
        Some(&canonical),
        "repo",
        super::ChatBinding::Resume("sess-9"),
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(chat_file(&generated, "sess-9", "chat-messages.json")).unwrap(),
        "[\"newer\"]"
    );

    let rebound = temp.path().join("rebound");
    save_chat(&canonical, "sess-9", "[\"bound\"]", 1_700_000_000);
    super::bind_chat(
        &rebound,
        Some(&canonical),
        "repo",
        super::ChatBinding::Resume("sess-9"),
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(chat_file(&rebound, "sess-9", "chat-messages.json")).unwrap(),
        "[\"bound\"]",
        "the node's own chat wins over a more recent chat of another session"
    );
}

#[test]
fn a_session_id_that_is_not_a_folder_name_is_left_unbound() {
    let temp = tempfile::tempdir().unwrap();
    for id in ["", "..", "a/b", r"a\b"] {
        super::bind_chat(temp.path(), None, "repo", super::ChatBinding::Fresh(id)).unwrap();
    }
    assert!(!temp.path().join("projects").exists());
}

#[test]
fn the_transcript_is_the_most_recently_saved_copy_of_the_session_chat() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().join("canonical");
    let node = temp.path().join("node");
    assert_eq!(
        super::newest_chat_messages(&[canonical.clone(), node.clone()], "repo", "sess-1"),
        None
    );
    save_chat(
        &canonical,
        "sess-1",
        "[\"before the switch\"]",
        1_800_000_000,
    );
    save_chat(&node, "sess-1", "[\"after the switch\"]", 1_800_000_500);
    assert_eq!(
        super::newest_chat_messages(&[canonical, node.clone()], "repo", "sess-1"),
        Some(chat_file(&node, "sess-1", "chat-messages.json"))
    );
}

#[test]
fn freebuff_config_dir_is_translated_for_wsl() {
    let resolved = crate::env::ResolvedPath {
        host_path: "wsl".into(),
        spawn_path: "/home/u/repo".into(),
        raw_path: "/home/u/repo".into(),
        env_type: EnvType::Wsl,
    };
    assert_eq!(
        super::settings_env_value(
            &resolved,
            std::path::Path::new(r"C:\Users\u\AppData\Roaming\freebuff-settings\7")
        ),
        "/mnt/c/Users/u/AppData/Roaming/freebuff-settings/7"
    );
}

#[test]
fn project_name_reads_both_path_separators() {
    assert_eq!(super::project_name(r"F:\src\repo"), Some("repo".into()));
    assert_eq!(super::project_name("/home/u/repo/"), Some("repo".into()));
    assert_eq!(super::project_name(""), None);
}

#[test]
fn fresh_spawn_prepare_wires_session_assign_args() {
    let config = ResolvedAgentConfig {
        model: None,
        effort: None,
        extra_args: None,
        permission_mode: None,
        agent: None,
    };
    let input = HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform: Platform::Windows,
        runtime: EnvType::Windows,
        session: SessionIdModeRef::Assign("fresh-uuid-99"),
        config: &config,
        prefill: Some("start work"),
        sandbox: false,
    };
    let prepared = FREEBUFF.prepare_launch(input);
    assert_eq!(
        prepared.recipe.base_args,
        vec!["--continue", "fresh-uuid-99"],
        "fresh spawn must pass the assigned session id and never the prompt on argv"
    );
}

#[test]
fn resume_prepare_wires_resume_args() {
    let config = ResolvedAgentConfig {
        model: None,
        effort: None,
        extra_args: None,
        permission_mode: None,
        agent: None,
    };
    let input = HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform: Platform::Linux,
        runtime: EnvType::Windows,
        session: SessionIdModeRef::Resume {
            id: "existing-uuid-100",
            cause: crate::agent::spawn::ResumeCause::Explicit,
        },
        config: &config,
        prefill: None,
        sandbox: false,
    };
    let prepared = FREEBUFF.prepare_launch(input);
    assert_eq!(
        prepared.recipe.base_args,
        vec!["--continue", "existing-uuid-100"],
        "resume spawn must pass resume args via --continue"
    );
}

#[test]
fn chat_files_are_a_readable_transcript_and_a_native_turn_pull() {
    let caps = crate::agent::capabilities::capabilities_for(&FREEBUFF);
    assert!(caps.produces_readable_transcript);
    assert!(caps.supports_native_turn_pull);
    assert!(!caps.requires_attention_hook);
}
