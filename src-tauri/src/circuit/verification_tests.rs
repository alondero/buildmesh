use super::*;
use crate::models::SessionStatus;
fn wrapup_test_node() -> crate::models::AgentNode {
    crate::models::AgentNode {
        launch_configuration: None,
        id: 1,
        mesh_id: 1,
        name: "gh1-missing".to_string(),
        path: std::env::temp_dir()
            .join("bm-observe-missing-mesh")
            .to_string_lossy()
            .to_string(),
        branch: "main".to_string(),
        env: crate::models::EnvType::default(),
        provider: "anthropic".to_string(),
        status: SessionStatus::Running,
        cli_session_id: None,
        worktree_name: Some("gh1-missing".to_string()),
        use_worktree: true,
        is_pinned: false,
        source_issue: Some(1),
        source_pr: None,
        head_repo_owner: None,
        head_repo_clone_url: None,
        source_pr_pinned_sha: None,
        lifecycle: None,
        signal_health: None,
        position: 0,
        created_at: chrono::Utc::now(),
        status_changed_at: None,
        worktree_path: None,
        project_scope: None,
    }
}

#[test]
fn observe_wrapup_git_state_uses_actual_branch_without_github_lookup() {
    let dir = tempfile::tempdir().unwrap();
    let repo = git2::Repository::init(dir.path()).unwrap();
    let tree_id = repo.index().unwrap().write_tree().unwrap();
    let tree = repo.find_tree(tree_id).unwrap();
    let signature = git2::Signature::now("test", "test@example.com").unwrap();
    let commit = repo
        .commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
        .unwrap();
    repo.branch(
        "renamed-implementation",
        &repo.find_commit(commit).unwrap(),
        false,
    )
    .unwrap();
    repo.set_head("refs/heads/renamed-implementation").unwrap();
    repo.remote("origin", "https://github.com/example/repo.git")
        .unwrap();
    repo.reference(
        "refs/remotes/origin/renamed-implementation",
        commit,
        true,
        "test",
    )
    .unwrap();
    repo.find_branch("renamed-implementation", git2::BranchType::Local)
        .unwrap()
        .set_upstream(Some("origin/renamed-implementation"))
        .unwrap();
    let worktree_path = dir.path().join("original-worktree-name");
    let branch_ref = repo
        .find_reference("refs/heads/renamed-implementation")
        .unwrap();
    let mut options = git2::WorktreeAddOptions::new();
    options.reference(Some(&branch_ref));

    repo.set_head_detached(commit).unwrap();
    repo.worktree("original-worktree-name", &worktree_path, Some(&options))
        .unwrap();
    let mut node = wrapup_test_node();
    node.path = dir.path().to_string_lossy().into_owned();
    node.worktree_name = Some("original-worktree-name".into());
    node.worktree_path = Some(worktree_path.to_string_lossy().into_owned());
    let state = observe_wrapup_git_state(&node);
    assert_eq!(state.branch.as_deref(), Some("renamed-implementation"));
    assert_ne!(state.branch, node.worktree_name);
    assert!(state.pushed);
    assert!(wrapup_reasons(&state).is_empty());
    assert!(state.pr_url.is_none());
}

#[cfg(target_os = "windows")]
#[test]
fn observe_wrapup_git_state_clean_when_target_is_a_junction() {
    use crate::env::test_helpers::{init_repo_with_commit, junction_dir};
    let td = crate::env::test_helpers::TestDir::new("wrapup_junction");
    let repo = init_repo_with_commit(
        td.path(),
        &[("f.txt", "a\n"), ("src-tauri/.gitignore", "/target/\n")],
    );
    let branch = crate::git::primitives::head_branch_name(&repo).unwrap();
    let head = repo.head().unwrap().peel_to_commit().unwrap();

    repo.remote("origin", "https://github.com/example/repo.git")
        .unwrap();
    repo.reference(
        &format!("refs/remotes/origin/{}", branch),
        head.id(),
        true,
        "test",
    )
    .unwrap();
    repo.find_branch(&branch, git2::BranchType::Local)
        .unwrap()
        .set_upstream(Some(&format!("origin/{}", branch)))
        .unwrap();

    let payload = td.sibling("payload");
    std::fs::create_dir_all(payload.join("debug")).unwrap();
    std::fs::write(payload.join("debug").join("build.bin"), b"x").unwrap();
    junction_dir(&td.path().join("src-tauri").join("target"), &payload);

    let mut node = wrapup_test_node();
    node.path = td.path().to_string_lossy().into_owned();
    node.worktree_name = None;
    node.use_worktree = false;
    node.worktree_path = None;

    let state = observe_wrapup_git_state(&node);
    assert!(
        state.repo_error.is_none(),
        "the fixture worktree must open: {:?}",
        state.repo_error
    );
    assert!(
        !state.dirty,
        "a junctioned `target/` must not read as uncommitted changes (#2193)"
    );
    assert!(
        !wrapup_reasons(&state)
            .iter()
            .any(|r| r.contains("uncommitted changes")),
        "the wrap-up correction must not blame changes that do not exist: {:?}",
        wrapup_reasons(&state)
    );

    std::fs::write(td.path().join("f.txt"), "changed\n").unwrap();
    assert!(
        observe_wrapup_git_state(&node).dirty,
        "a modified tracked file is real uncommitted work and must be reported"
    );
}
