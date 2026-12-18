use std::fs;
use std::path::{Path, PathBuf};

use git2::{Oid, Repository, WorktreeAddOptions};

use super::{changed_paths_in, compute_report, pair_conflict, OverlapNodeInput};
use crate::env::test_helpers::{commit_file, init_repo_with_commit, repo_is_dirty, TestDir};
use crate::git::state::Baseline;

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

fn base_repo(root: &Path, files: &[(&str, &str)]) -> (Repository, Oid) {
    fs::create_dir_all(root).unwrap();
    let repo = init_repo_with_commit(root, files);
    let initial = repo.head().unwrap().peel_to_commit().unwrap().id();
    repo.reference("refs/remotes/origin/main", initial, true, "test")
        .unwrap();
    (repo, initial)
}

fn input(id: i64, name: &str, path: &Path) -> OverlapNodeInput {
    OverlapNodeInput {
        node_id: id,
        node_name: name.to_string(),
        repo_path: path_string(path),
    }
}

#[test]
fn report_lists_only_files_changed_by_more_than_one_node_with_their_nodes() {
    let td = TestDir::new("overlap_report_files");
    let root = td.path().join("repo");
    let (repo, initial) = base_repo(
        &root,
        &[
            ("shared.txt", "one\ntwo\nthree\n"),
            ("unique.txt", "base\n"),
        ],
    );
    let node_a = add_worktree(&repo, &td, "node-a", initial);
    let node_b = add_worktree(&repo, &td, "node-b", initial);
    let node_c = add_worktree(&repo, &td, "node-c", initial);

    fs::write(node_a.join("shared.txt"), "one\ntwo\na\n").unwrap();
    fs::write(node_c.join("unique.txt"), "node-c\n").unwrap();

    let repo_b = Repository::open(&node_b).unwrap();
    commit_file(&repo_b, &node_b, "shared.txt", "one\nb\nthree\n");

    let report = compute_report(
        7,
        &path_string(&root),
        "origin/main",
        &[
            input(1, "node-a", &node_a),
            input(2, "node-b", &node_b),
            input(3, "node-c", &node_c),
        ],
    )
    .unwrap();

    assert_eq!(report.mesh_id, 7);
    assert_eq!(report.base_ref, "origin/main");
    assert!(report.base_ref_available);
    assert_eq!(report.files.len(), 1);
    assert_eq!(report.files[0].path, "shared.txt");
    assert_eq!(report.files[0].node_ids, vec![1, 2]);
    assert_eq!(report.pairs.len(), 1);
    assert_eq!(report.pairs[0].node_a_id, 1);
    assert_eq!(report.pairs[0].node_b_id, 2);
    assert_eq!(report.pairs[0].shared_paths, vec!["shared.txt".to_string()]);
    let status_c = report.nodes.iter().find(|node| node.node_id == 3).unwrap();
    assert_eq!(status_c.changed_files, 1);
    assert_eq!(status_c.listed_files, 1);
    assert!(!status_c.window_truncated);
    assert!(status_c.error.is_none());
}

#[test]
fn report_marks_stale_base_and_conflict_with_current_base_ref() {
    let td = TestDir::new("overlap_stale_conflict");
    let root = td.path().join("repo");
    let repo = base_repo(
        &root,
        &[
            ("shared.txt", "one\ntwo\nthree\nfour\nfive\n"),
            ("other.txt", "base\n"),
        ],
    )
    .0;
    let initial = repo.head().unwrap().peel_to_commit().unwrap().id();
    let node_a = add_worktree(&repo, &td, "node-a", initial);
    let node_b = add_worktree(&repo, &td, "node-b", initial);
    let base_advance = add_worktree(&repo, &td, "base-advance", initial);

    let repo_a = Repository::open(&node_a).unwrap();
    commit_file(
        &repo_a,
        &node_a,
        "shared.txt",
        "node-a\ntwo\nthree\nfour\nfive\n",
    );
    let repo_b = Repository::open(&node_b).unwrap();
    commit_file(
        &repo_b,
        &node_b,
        "shared.txt",
        "one\ntwo\nthree\nfour\nnode-b\n",
    );

    let repo_base = Repository::open(&base_advance).unwrap();
    let advanced = commit_file(
        &repo_base,
        &base_advance,
        "shared.txt",
        "upstream\ntwo\nthree\nfour\nfive\n",
    );
    repo.reference("refs/remotes/origin/main", advanced, true, "test")
        .unwrap();

    let report = compute_report(
        9,
        &path_string(&root),
        "origin/main",
        &[input(1, "node-a", &node_a), input(2, "node-b", &node_b)],
    )
    .unwrap();

    let status_a = report.nodes.iter().find(|node| node.node_id == 1).unwrap();
    let status_b = report.nodes.iter().find(|node| node.node_id == 2).unwrap();
    assert!(status_a.stale_base);
    assert_eq!(status_a.base_commits_behind, 1);
    assert!(status_a.conflicts_with_base);
    assert!(status_b.stale_base);
    assert_eq!(status_b.base_commits_behind, 1);
    assert!(!status_b.conflicts_with_base);
}

#[test]
fn pair_conflict_reports_conflicting_paths_without_touching_either_worktree() {
    let td = TestDir::new("overlap_pair_conflict");
    let root = td.path().join("repo");
    let (repo, initial) = base_repo(&root, &[("shared.txt", "one\ntwo\nthree\nfour\nfive\n")]);
    let node_a = add_worktree(&repo, &td, "node-a", initial);
    let node_b = add_worktree(&repo, &td, "node-b", initial);
    let node_c = add_worktree(&repo, &td, "node-c", initial);

    let repo_a = Repository::open(&node_a).unwrap();
    commit_file(
        &repo_a,
        &node_a,
        "shared.txt",
        "one\ntwo-a\nthree\nfour\nfive\n",
    );
    let repo_b = Repository::open(&node_b).unwrap();
    commit_file(
        &repo_b,
        &node_b,
        "shared.txt",
        "one\ntwo-b\nthree\nfour\nfive\n",
    );
    let repo_c = Repository::open(&node_c).unwrap();
    commit_file(
        &repo_c,
        &node_c,
        "shared.txt",
        "one\ntwo\nthree\nfour\nfive-c\n",
    );

    let a_content_before = fs::read_to_string(node_a.join("shared.txt")).unwrap();
    let b_content_before = fs::read_to_string(node_b.join("shared.txt")).unwrap();
    assert!(!repo_is_dirty(&node_a));
    assert!(!repo_is_dirty(&node_b));

    let conflicting = pair_conflict(1, 2, &path_string(&node_a), &path_string(&node_b)).unwrap();
    assert!(conflicting.conflicts);
    assert_eq!(
        conflicting.conflicting_paths,
        vec!["shared.txt".to_string()]
    );

    let clean = pair_conflict(1, 3, &path_string(&node_a), &path_string(&node_c)).unwrap();
    assert!(!clean.conflicts);
    assert!(clean.conflicting_paths.is_empty());

    assert_eq!(
        fs::read_to_string(node_a.join("shared.txt")).unwrap(),
        a_content_before
    );
    assert_eq!(
        fs::read_to_string(node_b.join("shared.txt")).unwrap(),
        b_content_before
    );
    assert!(!repo_is_dirty(&node_a));
    assert!(!repo_is_dirty(&node_b));
    assert!(!repo_is_dirty(&node_c));
}

#[test]
fn pair_conflict_includes_uncommitted_and_untracked_worktree_changes() {
    let td = TestDir::new("overlap_pair_uncommitted");
    let root = td.path().join("repo");
    let (repo, initial) = base_repo(&root, &[("shared.txt", "one\ntwo\nthree\nfour\nfive\n")]);
    let node_a = add_worktree(&repo, &td, "node-a", initial);
    let node_b = add_worktree(&repo, &td, "node-b", initial);
    let node_c = add_worktree(&repo, &td, "node-c", initial);

    fs::write(node_a.join("shared.txt"), "one\ntwo-a\nthree\nfour\nfive\n").unwrap();
    fs::write(node_b.join("shared.txt"), "one\ntwo-b\nthree\nfour\nfive\n").unwrap();
    fs::write(node_c.join("shared.txt"), "one\ntwo\nthree\nfour\nfive-c\n").unwrap();
    fs::write(node_a.join("new.txt"), "from-a\n").unwrap();
    fs::write(node_b.join("new.txt"), "from-b\n").unwrap();

    let repo_a = Repository::open(&node_a).unwrap();
    let repo_b = Repository::open(&node_b).unwrap();
    let index_a_before = fs::read(repo_a.path().join("index")).unwrap();
    let index_b_before = fs::read(repo_b.path().join("index")).unwrap();
    let a_content_before = fs::read_to_string(node_a.join("shared.txt")).unwrap();
    let b_content_before = fs::read_to_string(node_b.join("shared.txt")).unwrap();

    let conflicting = pair_conflict(1, 2, &path_string(&node_a), &path_string(&node_b)).unwrap();
    assert!(conflicting.conflicts);
    assert!(conflicting
        .conflicting_paths
        .contains(&"shared.txt".to_string()));
    assert!(conflicting
        .conflicting_paths
        .contains(&"new.txt".to_string()));

    let clean = pair_conflict(1, 3, &path_string(&node_a), &path_string(&node_c)).unwrap();
    assert!(!clean.conflicts);
    assert!(clean.conflicting_paths.is_empty());

    assert_eq!(
        fs::read_to_string(node_a.join("shared.txt")).unwrap(),
        a_content_before
    );
    assert_eq!(
        fs::read_to_string(node_b.join("shared.txt")).unwrap(),
        b_content_before
    );
    assert_eq!(
        fs::read(repo_a.path().join("index")).unwrap(),
        index_a_before
    );
    assert_eq!(
        fs::read(repo_b.path().join("index")).unwrap(),
        index_b_before
    );
    assert!(repo_is_dirty(&node_a));
    assert!(repo_is_dirty(&node_b));
    assert!(repo_is_dirty(&node_c));
}

#[test]
fn report_marks_uncommitted_worktree_conflict_with_current_base_ref() {
    let td = TestDir::new("overlap_uncommitted_base_conflict");
    let root = td.path().join("repo");
    let (repo, initial) = base_repo(&root, &[("shared.txt", "one\ntwo\nthree\nfour\nfive\n")]);
    let node_a = add_worktree(&repo, &td, "node-a", initial);
    let node_b = add_worktree(&repo, &td, "node-b", initial);
    let base_advance = add_worktree(&repo, &td, "base-advance", initial);

    let repo_base = Repository::open(&base_advance).unwrap();
    let advanced = commit_file(
        &repo_base,
        &base_advance,
        "shared.txt",
        "upstream\ntwo\nthree\nfour\nfive\n",
    );
    repo.reference("refs/remotes/origin/main", advanced, true, "test")
        .unwrap();

    fs::write(
        node_a.join("shared.txt"),
        "node-a\ntwo\nthree\nfour\nfive\n",
    )
    .unwrap();
    fs::write(node_b.join("shared.txt"), "one\ntwo\nthree\nfour\nnode-b\n").unwrap();

    let report = compute_report(
        11,
        &path_string(&root),
        "origin/main",
        &[input(1, "node-a", &node_a), input(2, "node-b", &node_b)],
    )
    .unwrap();

    let status_a = report.nodes.iter().find(|node| node.node_id == 1).unwrap();
    let status_b = report.nodes.iter().find(|node| node.node_id == 2).unwrap();
    assert!(status_a.stale_base);
    assert_eq!(status_a.base_commits_behind, 1);
    assert!(status_a.conflicts_with_base);
    assert!(status_b.stale_base);
    assert_eq!(status_b.base_commits_behind, 1);
    assert!(!status_b.conflicts_with_base);
    assert_eq!(
        fs::read_to_string(node_a.join("shared.txt")).unwrap(),
        "node-a\ntwo\nthree\nfour\nfive\n"
    );
    assert_eq!(
        fs::read_to_string(node_b.join("shared.txt")).unwrap(),
        "one\ntwo\nthree\nfour\nnode-b\n"
    );
}

#[test]
fn changed_paths_are_windowed_and_report_the_true_total() {
    let td = TestDir::new("overlap_path_window");
    let root = td.path().join("repo");
    let (repo, _initial) = base_repo(&root, &[("kept.txt", "content\n")]);
    let over = crate::git::state::MAX_CHANGED_FILES + 5;
    for index in 0..over {
        fs::write(root.join(format!("new-{index:05}.txt")), "one\ntwo\n").unwrap();
    }

    let window = changed_paths_in(&repo, &Baseline::BaseRef("origin/main".to_string())).unwrap();

    assert_eq!(window.total, over);
    assert_eq!(window.paths.len(), crate::git::state::MAX_CHANGED_FILES);
    assert!(window.truncated);
}
