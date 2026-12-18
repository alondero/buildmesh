use std::fs;
use std::path::{Path, PathBuf};

use git2::{Oid, Repository, WorktreeAddOptions};

use super::{pair_conflict_for_mesh, report_for_mesh};
use crate::db;
use crate::env::test_helpers::{commit_file, init_repo_with_commit, TestDir};
use crate::models::{EnvType, SessionStatus};

fn add_worktree(repo: &Repository, td: &TestDir, branch: &str, oid: Oid) -> PathBuf {
    let commit = repo.find_commit(oid).unwrap();
    repo.branch(branch, &commit, false).unwrap();
    let parent = td.path().join("worktrees");
    fs::create_dir_all(&parent).unwrap();
    let path = parent.join(branch);
    let mut options = WorktreeAddOptions::new();
    options.checkout_existing(true);
    let branch_ref = repo
        .find_branch(branch, git2::BranchType::Local)
        .unwrap()
        .into_reference();
    repo.worktree(branch, &path, Some(&options)).unwrap();
    drop(branch_ref);
    path
}

fn path_string(path: &Path) -> String {
    path.to_str().unwrap().to_string()
}

fn create_node(mesh_id: i64, root: &Path, name: &str, worktree: &Path) -> crate::models::AgentNode {
    db::create_agent_node(db::NewAgentNode {
        mesh_id,
        name,
        path: &path_string(root),
        branch: "origin/main",
        env: EnvType::Windows,
        provider: "anthropic",
        worktree_name: Some(name),
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: true,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: Some(&path_string(worktree)),
        spawn_configuration: None,
    })
    .unwrap()
}

#[test]
fn report_uses_only_live_nodes_and_lists_overlapping_files() {
    let _db = db::test_support::isolated();
    let td = TestDir::new("mesh_overlap_service");
    let root = td.path().join("repo");
    fs::create_dir_all(&root).unwrap();
    let repo = init_repo_with_commit(
        &root,
        &[
            ("shared.txt", "one\ntwo\nthree\n"),
            ("archived.txt", "base\n"),
        ],
    );
    let initial = repo.head().unwrap().peel_to_commit().unwrap().id();
    repo.reference("refs/remotes/origin/main", initial, true, "test")
        .unwrap();
    let mesh = db::create_mesh_with_base_ref_and_worktree(
        "overlap-mesh",
        &path_string(&root),
        "origin/main",
        true,
    )
    .unwrap();
    let node_a_tree = add_worktree(&repo, &td, "node-a", initial);
    let node_b_tree = add_worktree(&repo, &td, "node-b", initial);
    let archived_tree = add_worktree(&repo, &td, "node-archived", initial);
    let repo_a = Repository::open(&node_a_tree).unwrap();
    commit_file(&repo_a, &node_a_tree, "shared.txt", "one\ntwo-a\nthree\n");
    let repo_b = Repository::open(&node_b_tree).unwrap();
    commit_file(&repo_b, &node_b_tree, "shared.txt", "one\ntwo-b\nthree\n");
    fs::write(archived_tree.join("archived.txt"), "archived\n").unwrap();

    let node_a = create_node(mesh.id, &root, "node-a", &node_a_tree);
    let node_b = create_node(mesh.id, &root, "node-b", &node_b_tree);
    let archived = create_node(mesh.id, &root, "node-archived", &archived_tree);
    db::update_agent_node_status(archived.id, SessionStatus::Archived).unwrap();

    let report = report_for_mesh(mesh.id).unwrap();
    assert_eq!(report.mesh_id, mesh.id);
    assert!(report.base_ref_available);
    assert_eq!(report.nodes.len(), 2);
    assert!(report.nodes.iter().all(|node| node.node_id != archived.id));
    assert_eq!(report.files.len(), 1);
    assert_eq!(report.files[0].path, "shared.txt");
    assert_eq!(
        report.files[0].node_ids,
        vec![node_a.id as i32, node_b.id as i32]
    );
    assert_eq!(report.pairs.len(), 1);
    assert_eq!(report.pairs[0].node_a_id, node_a.id);
    assert_eq!(report.pairs[0].node_b_id, node_b.id);

    let conflict = pair_conflict_for_mesh(mesh.id, node_a.id, node_b.id).unwrap();
    assert!(conflict.conflicts);
    assert_eq!(conflict.conflicting_paths, vec!["shared.txt".to_string()]);
    assert!(pair_conflict_for_mesh(mesh.id, node_a.id, archived.id).is_err());
}
