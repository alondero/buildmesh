use super::*;
use crate::db::test_support;
use crate::models::WorktreeVariable;

fn settings(setup: Option<&str>, variables: &[(&str, &str)]) -> WorktreeEnvironment {
    WorktreeEnvironment {
        setup_command: setup.map(str::to_string),
        variables: variables
            .iter()
            .map(|(name, value)| WorktreeVariable {
                name: name.to_string(),
                value: value.to_string(),
            })
            .collect(),
    }
}

#[test]
fn saving_stores_the_normalised_settings_and_reports_a_setup_change() {
    let _db = test_support::isolated();
    let mesh = crate::db::create_mesh("save", "C:/buildmesh-worktree-env-save").unwrap();

    let saved = update_mesh_worktree_environment_blocking(
        mesh.id,
        &settings(Some(" npm ci "), &[("PORT", "{port}")]),
    )
    .expect("valid settings save");

    assert!(saved.setup_changed);
    assert_eq!(
        saved.environment,
        settings(Some("npm ci"), &[("PORT", "{port}")])
    );
    assert_eq!(
        crate::db::worktree_env::mesh_worktree_environment(mesh.id).unwrap(),
        saved.environment
    );

    let again = update_mesh_worktree_environment_blocking(
        mesh.id,
        &settings(Some("npm ci"), &[("PORT", "{port+1}")]),
    )
    .expect("a variable edit saves");
    assert!(!again.setup_changed);
}

#[test]
fn invalid_settings_are_refused_and_leave_the_stored_ones() {
    let _db = test_support::isolated();
    let mesh = crate::db::create_mesh("refuse", "C:/buildmesh-worktree-env-refuse").unwrap();
    update_mesh_worktree_environment_blocking(mesh.id, &settings(Some("npm ci"), &[])).unwrap();

    let error = update_mesh_worktree_environment_blocking(
        mesh.id,
        &settings(None, &[("BUILDMESH_PORT", "1")]),
    )
    .err()
    .expect("a reserved name is refused");

    assert!(error.contains("reserved"), "{error}");
    assert_eq!(
        crate::db::worktree_env::mesh_worktree_environment(mesh.id).unwrap(),
        settings(Some("npm ci"), &[])
    );
}

#[test]
fn saving_for_a_missing_mesh_is_an_error() {
    let _db = test_support::isolated();
    let error = update_mesh_worktree_environment_blocking(9_999_999, &settings(None, &[]))
        .err()
        .expect("no mesh, no save");
    assert!(error.contains("not found"), "{error}");
}

#[test]
fn the_preview_shows_what_the_first_slot_would_receive() {
    let preview = preview_worktree_variables(settings(None, &[("PORT", "{port+3}")])).unwrap();
    let port = preview
        .iter()
        .find(|variable| variable.name == "PORT")
        .expect("the user variable is previewed");
    assert_eq!(port.value, (worktree_env::PORT_RANGE_START + 3).to_string());
    assert!(preview_worktree_variables(settings(None, &[("PORT", "{port+99}")])).is_err());
}

#[test]
fn detection_reads_the_mesh_folder_and_reports_a_missing_one() {
    let _db = test_support::isolated();
    let folder = tempfile::tempdir().unwrap();
    std::fs::write(folder.path().join("package-lock.json"), "{}").unwrap();
    let mesh = crate::db::create_mesh(
        "detect",
        &folder.path().to_string_lossy().replace('\\', "/"),
    )
    .unwrap();

    let suggestion = detect_mesh_worktree_environment_blocking(mesh.id).unwrap();
    assert_eq!(
        suggestion.environment.setup_command.as_deref(),
        Some("npm ci")
    );

    let gone = crate::db::create_mesh("gone", "C:/buildmesh-worktree-env-no-such-folder").unwrap();
    let error = detect_mesh_worktree_environment_blocking(gone.id)
        .expect_err("a missing folder is reported");
    assert!(error.contains("Project folder unavailable"), "{error}");
}
