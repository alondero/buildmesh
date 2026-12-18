use std::cell::RefCell;

use serde_json::{json, Value};

use super::{SetterWriter, SetupEffects};
use crate::db::test_support;
use crate::services::mesh_setup::{self, catalog, SettingsWriter};

#[derive(Default)]
struct RecordedEffects {
    calls: RefCell<Vec<(&'static str, i64)>>,
}

impl SetupEffects for &RecordedEffects {
    fn worktree_directory_changed(&self, mesh_id: i64) {
        self.calls
            .borrow_mut()
            .push(("worktree_directory_changed", mesh_id));
    }

    fn pool_size_changed(&self, mesh_id: i64) {
        self.calls.borrow_mut().push(("pool_size_changed", mesh_id));
    }

    fn setup_command_changed(&self, mesh_id: i64) {
        self.calls
            .borrow_mut()
            .push(("setup_command_changed", mesh_id));
    }
}

fn read_back(mesh_id: i64) -> serde_json::Map<String, Value> {
    let mesh = crate::db::get_mesh_by_id(mesh_id).unwrap();
    let environment = crate::db::worktree_env::mesh_worktree_environment(mesh_id).unwrap();
    catalog::current_values(&mesh, &environment)
}

#[test]
fn every_proposable_setting_is_written_through_its_own_setter() {
    let _db = test_support::isolated();
    let repo = tempfile::tempdir().unwrap();
    let mesh = crate::db::create_mesh("writer", &repo.path().to_string_lossy()).unwrap();
    let proposals = [
        ("build_command", json!("npm run build")),
        ("run_command", json!("npm run dev")),
        ("root_build_command", json!("make all")),
        ("root_run_command", json!("make serve")),
        ("worktree_mode", json!("detached")),
        (
            "custom_commands",
            json!([{ "name": "Test", "command": "npm test" }]),
        ),
        ("use_worktree", json!(false)),
        ("base_ref", json!("origin/develop")),
        ("worktree_directory", json!("agent-worktrees")),
        ("pre_spawn_pool_size", json!(2)),
        ("circuit_run_capacity", json!(3)),
        (
            "worktree_environment",
            json!({ "setup_command": "npm ci", "variables": [{ "name": "PORT", "value": "{port}" }] }),
        ),
    ];
    let covered: std::collections::BTreeSet<&str> = proposals.iter().map(|(key, _)| *key).collect();
    let proposable: std::collections::BTreeSet<&str> =
        catalog::SETTINGS.iter().map(|spec| spec.key).collect();
    assert_eq!(covered, proposable, "cover every proposable setting");

    let effects = RecordedEffects::default();
    let writer = SetterWriter { effects: &effects };
    for (key, value) in &proposals {
        let mesh_row = crate::db::get_mesh_by_id(mesh.id).unwrap();
        let change = catalog::parse(&mesh_row, key, value).unwrap();
        let before = read_back(mesh.id);
        writer
            .write(mesh.id, &change)
            .unwrap_or_else(|error| panic!("{key}: {error}"));
        let after = read_back(mesh.id);
        assert_eq!(after[*key], change.value(), "{key} reads back as proposed");
        for other in proposable.iter().filter(|other| *other != key) {
            assert_eq!(
                after[*other], before[*other],
                "{key} must not change {other}"
            );
        }
    }
    assert_eq!(
        effects.calls.borrow().as_slice(),
        &[
            ("worktree_directory_changed", mesh.id),
            ("pool_size_changed", mesh.id),
            ("setup_command_changed", mesh.id),
        ]
    );
    let settings =
        std::fs::read_to_string(repo.path().join(".claude/settings.json")).unwrap_or_default();
    assert!(settings.contains("origin/develop"), "{settings}");
}

#[test]
fn a_rejected_setter_value_writes_nothing_and_triggers_no_effect() {
    let _db = test_support::isolated();
    let mesh = crate::db::create_mesh("refused", "C:/bm-refused-writer").unwrap();
    let effects = RecordedEffects::default();
    let writer = SetterWriter { effects: &effects };
    let before = crate::db::get_mesh_by_id(mesh.id)
        .unwrap()
        .pre_spawn_pool_size;
    let error = writer
        .write(mesh.id, &catalog::SetupChange::PreSpawnPoolSize(9))
        .unwrap_err();
    assert!(error.contains("invalid pool size"), "{error}");
    assert_eq!(
        crate::db::get_mesh_by_id(mesh.id)
            .unwrap()
            .pre_spawn_pool_size,
        before
    );
    assert!(effects.calls.borrow().is_empty());
}

#[test]
fn applying_needs_at_least_one_chosen_change() {
    let _db = test_support::isolated();
    let mesh = crate::db::create_mesh("empty-apply", "C:/bm-empty-apply").unwrap();
    let effects = RecordedEffects::default();
    let writer = SetterWriter { effects: &effects };
    let error = mesh_setup::apply(mesh.id, "any", &[], &writer).unwrap_err();
    assert_eq!(error, "Choose at least one change to apply");
}
