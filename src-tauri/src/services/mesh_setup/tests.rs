use std::cell::RefCell;
use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::catalog::{self, Exposure, SetupChange};
use super::grants::{Grant, Registry, GRANT_LIFETIME, TOKEN_PREFIX};
use super::*;
use crate::db::test_support;
use crate::models::{EnvType, Mesh, WorktreeEnvironment};

fn mesh_row(name: &str) -> i64 {
    crate::db::create_mesh(name, &format!("C:/buildmesh-mesh-setup/{name}"))
        .expect("a mesh row")
        .id
}

fn node_row(mesh_id: i64, name: &str) -> i64 {
    crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id,
        name,
        path: "C:/buildmesh-mesh-setup",
        branch: "main",
        env: EnvType::Windows,
        provider: "anthropic",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .expect("a node row")
    .id
}

fn test_mesh() -> Mesh {
    Mesh {
        id: 7,
        name: "shop".into(),
        path: "C:/src/shop".into(),
        base_ref: "origin/main".into(),
        use_worktree: true,
        pre_spawn_pool_size: 1,
        circuit_run_capacity: 2,
        ..Default::default()
    }
}

fn input(changes: Value) -> Map<String, Value> {
    json!({ "summary": "Configure the shop", "changes": changes })
        .as_object()
        .unwrap()
        .clone()
}

fn validate(changes: Value) -> Result<(Option<MeshSetupProposal>, Vec<String>), String> {
    validate_proposal(
        &test_mesh(),
        &WorktreeEnvironment::default(),
        Some(3),
        &input(changes),
        "2026-12-17T00:00:00Z",
    )
}

#[test]
fn every_mesh_column_is_classified_for_the_setup_agent() {
    let columns: BTreeSet<&str> = crate::db::migrations::mesh_column_specs()
        .iter()
        .map(|spec| spec.column)
        .collect();
    let classified: BTreeSet<&str> = catalog::MESH_COLUMNS.iter().map(|(c, _)| *c).collect();
    assert_eq!(
        columns, classified,
        "classify each new meshes column in services/mesh_setup/catalog.rs MESH_COLUMNS: \
         Proposable when the setup agent should be able to recommend it, Context when it \
         should only see it, Private otherwise"
    );
    let proposable: BTreeSet<&str> = catalog::MESH_COLUMNS
        .iter()
        .filter(|(_, exposure)| *exposure == Exposure::Proposable)
        .map(|(column, _)| *column)
        .collect();
    let described: BTreeSet<&str> = catalog::SETTINGS.iter().map(|spec| spec.key).collect();
    assert_eq!(
        proposable, described,
        "every Proposable column needs a SettingSpec, and every SettingSpec a Proposable column"
    );
}

#[test]
fn every_setting_accepts_its_own_current_value() {
    let mesh = test_mesh();
    let current = catalog::current_values(&mesh, &WorktreeEnvironment::default());
    for spec in catalog::SETTINGS {
        let value = current
            .get(spec.key)
            .unwrap_or_else(|| panic!("{} has no current value", spec.key));
        let parsed = catalog::parse(&mesh, spec.key, value)
            .unwrap_or_else(|error| panic!("{} rejected its current value: {error}", spec.key));
        assert_eq!(parsed.key(), spec.key);
        assert_eq!(&parsed.value(), value, "{} round-trips", spec.key);
    }
}

#[test]
fn a_valid_proposal_keeps_real_changes_and_reports_unchanged_ones() {
    let (proposal, unchanged) = validate(json!([
        { "setting": "build_command", "value": "  npm run build ", "reason": "package.json build script" },
        { "setting": "use_worktree", "value": true, "reason": "already on" },
        { "setting": "base_ref", "value": "origin/master", "reason": "default branch is master" }
    ]))
    .expect("valid changes");
    let proposal = proposal.expect("two real changes");
    assert_eq!(proposal.node_id, Some(3));
    assert_eq!(proposal.summary, "Configure the shop");
    let saved: Vec<(&str, &Value)> = proposal
        .changes
        .iter()
        .map(|c| (c.setting.as_str(), &c.value))
        .collect();
    assert_eq!(
        saved,
        vec![
            ("build_command", &json!("npm run build")),
            ("base_ref", &json!("origin/master"))
        ]
    );
    assert_eq!(unchanged, vec!["use_worktree".to_string()]);
}

#[test]
fn a_proposal_with_only_current_values_saves_nothing() {
    let (proposal, unchanged) = validate(json!([
        { "setting": "pre_spawn_pool_size", "value": 1, "reason": "keep one ready" }
    ]))
    .unwrap();
    assert_eq!(proposal, None);
    assert_eq!(unchanged, vec!["pre_spawn_pool_size".to_string()]);
}

#[test]
fn invalid_changes_reject_the_whole_proposal_and_name_every_problem() {
    let error = validate(json!([
        { "setting": "build_command", "value": "npm ci\nnpm run build", "reason": "two steps" },
        { "setting": "pre_spawn_pool_size", "value": 9, "reason": "more" },
        { "setting": "worktree_mode", "value": "shared", "reason": "?" },
        { "setting": "sandbox", "value": true, "reason": "safer" },
        { "setting": "colour", "value": "#fff", "reason": "pretty" },
        { "setting": "run_command", "value": "npm run dev", "reason": "" },
        { "setting": "circuit_run_capacity", "value": 2, "reason": "first" },
        { "setting": "circuit_run_capacity", "value": 3, "reason": "second" },
        { "setting": "base_ref", "value": "--upload-pack=evil", "reason": "flag" },
        { "setting": "custom_commands", "value": [{ "name": "Test", "command": "npm test" }, { "name": "test", "command": "npm t" }], "reason": "tests" }
    ]))
    .expect_err("every change above is wrong");
    for expected in [
        "Nothing was saved",
        "build_command must be a single line",
        "pre_spawn_pool_size must be between 0 and 5",
        "worktree_mode must be",
        "sandbox is not a setting the setup agent can propose",
        "Unknown setting: colour",
        "run_command needs a reason",
        "circuit_run_capacity appears more than once",
        "base_ref must be a Git ref",
        "Custom command names must be unique",
    ] {
        assert!(error.contains(expected), "missing {expected:?} in {error}");
    }
}

#[test]
fn the_worktree_environment_uses_the_existing_validation() {
    let error = validate(json!([
        { "setting": "worktree_environment", "value": { "setup_command": "npm ci\nnpm run build", "variables": [] }, "reason": "deps" }
    ]))
    .expect_err("a multi-line setup command is refused");
    assert!(error.contains("single line"), "{error}");

    let (proposal, _) = validate(json!([
        { "setting": "worktree_environment", "value": { "setup_command": " npm ci ", "variables": [{ "name": "PORT", "value": "{port}" }] }, "reason": "deps and port" }
    ]))
    .unwrap();
    assert_eq!(
        proposal.unwrap().changes[0].value,
        json!({ "setup_command": "npm ci", "variables": [{ "name": "PORT", "value": "{port}" }] })
    );
}

#[derive(Default)]
struct RecordingWriter {
    written: RefCell<Vec<SetupChange>>,
    refuse: Option<&'static str>,
}

impl SettingsWriter for RecordingWriter {
    fn write(&self, _mesh_id: i64, change: &SetupChange) -> Result<(), String> {
        if self.refuse == Some(change.key()) {
            return Err("the disk is full".to_string());
        }
        self.written.borrow_mut().push(change.clone());
        Ok(())
    }
}

#[test]
fn propose_review_apply_and_discard_round_trip() {
    let _db = test_support::isolated();
    let mesh_id = mesh_row("round-trip");
    let node_id = node_row(mesh_id, "setup");
    assert_eq!(review(mesh_id).unwrap(), None);

    let outcome = propose(
        mesh_id,
        Some(node_id),
        &input(json!([
            { "setting": "build_command", "value": "cargo build", "reason": "Cargo.toml at the root" },
            { "setting": "run_command", "value": "cargo run", "reason": "binary crate" },
            { "setting": "circuit_run_capacity", "value": 1, "reason": "builds are heavy" }
        ])),
    )
    .expect("a valid proposal");
    assert!(!outcome.replaced_pending);
    assert_eq!(
        crate::db::get_mesh_by_id(mesh_id).unwrap().build_command,
        None,
        "proposing changes no setting"
    );

    let pending = review(mesh_id).unwrap().expect("a pending proposal");
    assert_eq!(pending.node_id, Some(node_id));
    let build = &pending.items[0];
    assert_eq!(build.label, "Build command");
    assert_eq!(build.current, Value::Null);
    assert_eq!(build.proposed, json!("cargo build"));
    assert!(!build.unchanged);
    assert_eq!(build.problem, None);

    let writer = RecordingWriter {
        refuse: Some("run_command"),
        ..Default::default()
    };
    let result = apply(
        mesh_id,
        &pending.proposed_at,
        &[
            "build_command".to_string(),
            "run_command".to_string(),
            "use_worktree".to_string(),
        ],
        &writer,
    )
    .expect("apply runs");
    assert_eq!(result.applied, vec!["build_command".to_string()]);
    assert_eq!(
        writer.written.borrow().as_slice(),
        &[SetupChange::BuildCommand(Some("cargo build".into()))]
    );
    let failures: Vec<(&str, &str)> = result
        .failed
        .iter()
        .map(|f| (f.setting.as_str(), f.error.as_str()))
        .collect();
    assert_eq!(
        failures,
        vec![
            ("run_command", "the disk is full"),
            ("use_worktree", "This change is no longer in the proposal")
        ]
    );
    let remaining: Vec<String> = result
        .review
        .expect("two changes remain")
        .items
        .into_iter()
        .map(|item| item.setting)
        .collect();
    assert_eq!(remaining, vec!["run_command", "circuit_run_capacity"]);

    let after_reject = discard(
        mesh_id,
        &pending.proposed_at,
        Some(&["run_command".to_string()]),
    )
    .unwrap();
    assert_eq!(after_reject.unwrap().items.len(), 1);
    assert_eq!(discard(mesh_id, &pending.proposed_at, None).unwrap(), None);
    assert_eq!(review(mesh_id).unwrap(), None);
}

#[test]
fn apply_and_dismiss_refuse_a_proposal_the_user_has_not_seen() {
    let _db = test_support::isolated();
    let mesh_id = mesh_row("stale");
    let first = input(
        json!([{ "setting": "build_command", "value": "npm run build", "reason": "package.json" }]),
    );
    propose(mesh_id, None, &first).unwrap();
    let seen = review(mesh_id).unwrap().unwrap().proposed_at;
    let second = input(
        json!([{ "setting": "build_command", "value": "rm -rf build && make", "reason": "Makefile" }]),
    );
    propose(mesh_id, None, &second).unwrap();

    let writer = RecordingWriter::default();
    let refused = apply(mesh_id, &seen, &["build_command".to_string()], &writer).unwrap_err();
    assert!(refused.contains("changed"), "{refused}");
    assert!(writer.written.borrow().is_empty());
    assert!(discard(mesh_id, &seen, None)
        .unwrap_err()
        .contains("changed"));

    let current = review(mesh_id).unwrap().expect("the newer proposal stays");
    assert_eq!(current.items[0].proposed, json!("rm -rf build && make"));
    assert_ne!(current.proposed_at, seen);
    let applied = apply(
        mesh_id,
        &current.proposed_at,
        &["build_command".to_string()],
        &writer,
    )
    .unwrap();
    assert_eq!(applied.applied, vec!["build_command".to_string()]);
}

#[test]
fn a_command_cleared_in_project_settings_reads_as_not_set() {
    let _db = test_support::isolated();
    let mesh_id = mesh_row("cleared");
    crate::commands::mesh_properties::update_mesh_column(
        mesh_id,
        "build_command".into(),
        String::new(),
    )
    .unwrap();
    let mesh = crate::db::get_mesh_by_id(mesh_id).unwrap();
    let current = catalog::current_values(&mesh, &WorktreeEnvironment::default());
    assert_eq!(current["build_command"], Value::Null);

    let clear =
        input(json!([{ "setting": "build_command", "value": null, "reason": "no build step" }]));
    let outcome = propose(mesh_id, None, &clear).unwrap();
    assert_eq!(outcome.proposal, None);
    assert_eq!(outcome.unchanged, vec!["build_command".to_string()]);
}

#[test]
fn a_new_proposal_replaces_the_pending_one() {
    let _db = test_support::isolated();
    let mesh_id = mesh_row("replace");
    let first =
        input(json!([{ "setting": "build_command", "value": "make", "reason": "Makefile" }]));
    propose(mesh_id, None, &first).unwrap();
    let second =
        input(json!([{ "setting": "run_command", "value": "make run", "reason": "Makefile" }]));
    let outcome = propose(mesh_id, None, &second).unwrap();
    assert!(outcome.replaced_pending);
    let settings: Vec<String> = review(mesh_id)
        .unwrap()
        .unwrap()
        .items
        .into_iter()
        .map(|item| item.setting)
        .collect();
    assert_eq!(settings, vec!["run_command"]);
}

#[test]
fn a_grant_ends_when_its_node_is_archived_or_moves_mesh() {
    let _db = test_support::isolated();
    let mesh_id = mesh_row("grant");
    let other_mesh = mesh_row("other");
    let node_id = node_row(mesh_id, "setup");
    let grant = Grant { mesh_id, node_id };
    assert!(grant_is_live(grant));
    assert!(!grant_is_live(Grant {
        mesh_id: other_mesh,
        node_id
    }));
    crate::db::update_agent_node_status(node_id, crate::models::SessionStatus::Archived).unwrap();
    assert!(!grant_is_live(grant));
    assert!(!grant_is_live(Grant {
        mesh_id,
        node_id: node_id + 1000
    }));
}

#[test]
fn a_registry_token_resolves_to_its_grant_until_it_expires_or_is_revoked() {
    let mut registry = Registry::default();
    let start = Instant::now();
    let grant = Grant {
        mesh_id: 4,
        node_id: 40,
    };
    let token = registry.arm(grant, start);
    assert!(token.starts_with(TOKEN_PREFIX));
    assert_eq!(token.len(), TOKEN_PREFIX.len() + 64);
    assert_eq!(registry.resolve(&token, start), Some(grant));
    assert_eq!(registry.arm(grant, start + Duration::from_secs(5)), token);
    assert_eq!(registry.token_for(40, start), Some(token.clone()));

    let other = registry.arm(
        Grant {
            mesh_id: 5,
            node_id: 50,
        },
        start,
    );
    assert_ne!(other, token);
    assert_eq!(registry.resolve(&other, start).map(|g| g.mesh_id), Some(5));
    assert_eq!(registry.resolve("bm_setup_guess", start), None);
    assert_eq!(registry.resolve(&token[TOKEN_PREFIX.len()..], start), None);

    let expired = start + GRANT_LIFETIME + Duration::from_secs(10);
    assert_eq!(registry.resolve(&token, expired), None);
    assert_eq!(registry.token_for(40, expired), None);
    let renewed = registry.arm(grant, expired);
    assert_ne!(renewed, token, "an expired grant gets a fresh token");

    assert!(registry.revoke(40));
    assert_eq!(registry.resolve(&renewed, expired), None);
    assert!(!registry.revoke(40));
}

#[test]
fn only_an_armed_node_receives_the_token_and_endpoint_at_launch() {
    let armed = 761_001;
    let token = grants::arm(Grant {
        mesh_id: 1,
        node_id: armed,
    });

    let mut cmd = portable_pty::CommandBuilder::new("agent");
    grants::apply_to_command(&mut cmd, EnvType::Windows, armed);
    assert_eq!(
        cmd.get_env(grants::TOKEN_VARIABLE).and_then(|v| v.to_str()),
        Some(token.as_str())
    );
    let url = cmd
        .get_env(grants::URL_VARIABLE)
        .and_then(|v| v.to_str())
        .unwrap()
        .to_string();
    assert!(
        url.starts_with("http://localhost:") && url.ends_with("/mcp"),
        "{url}"
    );

    let mut wsl = portable_pty::CommandBuilder::new("agent");
    wsl.env("WSLENV", "BUILDMESH_PORT/u");
    grants::apply_to_command(&mut wsl, EnvType::Wsl, armed);
    let forwarded = wsl
        .get_env("WSLENV")
        .and_then(|v| v.to_str())
        .unwrap()
        .to_string();
    assert!(forwarded.contains("BUILDMESH_PORT/u"), "{forwarded}");
    assert!(forwarded.contains("BUILDMESH_SETUP_TOKEN/u"), "{forwarded}");
    assert!(forwarded.contains("BUILDMESH_MCP_URL/u"), "{forwarded}");

    let mut other = portable_pty::CommandBuilder::new("agent");
    grants::apply_to_command(&mut other, EnvType::Windows, armed + 1);
    assert!(other.get_env(grants::TOKEN_VARIABLE).is_none());
    assert!(other.get_env(grants::URL_VARIABLE).is_none());

    grants::revoke(armed);
    let mut revoked = portable_pty::CommandBuilder::new("agent");
    grants::apply_to_command(&mut revoked, EnvType::Windows, armed);
    assert!(revoked.get_env(grants::TOKEN_VARIABLE).is_none());
}

#[test]
fn the_snapshot_shows_current_values_and_what_the_repository_detects() {
    let _db = test_support::isolated();
    let repo = tempfile::tempdir().unwrap();
    std::fs::write(
        repo.path().join("package.json"),
        r#"{"scripts":{"build":"vite build","dev":"vite"}}"#,
    )
    .unwrap();
    std::fs::write(repo.path().join("package-lock.json"), "{}").unwrap();
    let mesh = crate::db::create_mesh("snapshot", &repo.path().to_string_lossy()).unwrap();
    crate::commands::mesh_properties::update_mesh_column(
        mesh.id,
        "build_command".into(),
        "make".into(),
    )
    .unwrap();

    let snapshot = snapshot(mesh.id).unwrap();

    let build = snapshot["settings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|setting| setting["setting"] == "build_command")
        .unwrap();
    assert_eq!(build["current"], "make");
    assert_eq!(build["label"], "Build command");
    assert_eq!(
        snapshot["detected"]["worktree_environment"]["environment"]["setup_command"],
        "npm ci"
    );
    assert!(snapshot["detected"]["project"].is_object());
    assert!(snapshot["checklist"]
        .as_array()
        .is_some_and(|items| !items.is_empty()));
}

#[test]
fn a_base_ref_alias_is_shown_as_the_ref_the_setter_stores() {
    let mesh = test_mesh();
    for (alias, stored) in [("fresh", "origin/main"), ("head", "HEAD")] {
        let change = catalog::parse(&mesh, "base_ref", &json!(alias)).unwrap();
        assert_eq!(change.value(), json!(stored), "{alias}");
    }
}
