//! Tests for the capability-shaped state reads (issue #2526).
//!
//! Two behaviours are pinned here:
//!
//! 1. **The two changed-file views agree.** The Changed Files Section
//! 2. **The unborn-HEAD fallback.** A repository with no commits has no tree

use std::collections::HashMap;

use super::{
    changed_file_list_at, changed_summary_at, commits_since_base_at, summarize_statuses, Baseline,
};

fn status_at(path: &str) -> Result<super::StatusList, super::GitQueryError> {
    let repo = primitives::open_at(path).map_err(super::GitQueryError::Open)?;
    super::status_in(&repo)
}
use crate::env::test_helpers::{commit_file, init_repo_with_commit, TestDir};
use crate::git::primitives;

fn head_of(path: &str) -> (bool, Option<String>, String) {
    let repo = git2::Repository::open(path).unwrap();
    let Ok(head) = repo.head() else {
        return (true, None, String::new());
    };
    let short_sha = head
        .target()
        .map(|oid| primitives::short_sha(&repo, oid))
        .unwrap_or_default();
    (
        false,
        head.shorthand().ok().map(|name| name.to_string()),
        short_sha,
    )
}

/// A repository with a mixed change set: one modified file, one deleted
/// file, one staged addition, one untracked file, and one ignored file.
///
/// The committed `.gitignore` covers `ignored.txt`, so that file must not
/// appear in either view.
fn mixed_change_set() -> TestDir {
    let td = TestDir::new("state_mixed_change_set");
    let root = td.path();
    init_repo_with_commit(
        root,
        &[
            ("modified.txt", "one\ntwo\nthree\n"),
            ("deleted.txt", "gone\n"),
            (".gitignore", "ignored.txt\n"),
        ],
    );

    // Modified: "two" becomes "two-changed", and a fourth line is appended.
    std::fs::write(root.join("modified.txt"), "one\ntwo-changed\nthree\nfour\n").unwrap();
    // Deleted from the working tree.
    std::fs::remove_file(root.join("deleted.txt")).unwrap();
    // Staged addition — in the index, so it reads as "added", not "untracked".
    std::fs::write(root.join("added.txt"), "new\nlines\n").unwrap();
    let repo = git2::Repository::open(root).unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(std::path::Path::new("added.txt")).unwrap();
    index.write().unwrap();
    // Untracked — on disk, not in the index.
    std::fs::write(root.join("untracked.txt"), "loose\n").unwrap();
    // Ignored — covered by the committed `.gitignore`.
    std::fs::write(root.join("ignored.txt"), "hidden\n").unwrap();

    td
}

/// The line counts of a view, keyed by path.
fn counts_by_path<T>(
    entries: &[T],
    path: impl Fn(&T) -> &str,
    counts: impl Fn(&T) -> (usize, usize),
) -> HashMap<String, (usize, usize)> {
    entries
        .iter()
        .map(|entry| (path(entry).to_string(), counts(entry)))
        .collect()
}

/// The two views agree on the line counts of every changed file.
///
/// The Changed Files Section reads the working tree; the Node Change Set
/// reads a base ref. Pointed at the same baseline — `HEAD` — they must
/// describe the same change set with the same line counts, because both
/// derive the counts from `git::status_stats::delta_counts`.
#[test]
fn the_two_changed_file_views_agree_on_line_counts() {
    let td = mixed_change_set();
    let path = td.path().to_str().unwrap();

    let working = status_at(path).unwrap();
    let since_head = changed_file_list_at(path, Baseline::BaseRef("HEAD".to_string())).unwrap();

    let status_counts = counts_by_path(
        &working.files,
        |entry| entry.path.as_str(),
        |entry| (entry.additions, entry.deletions),
    );
    let change_counts = counts_by_path(
        &since_head.files,
        |entry| entry.path.as_str(),
        |entry| (entry.additions, entry.deletions),
    );

    // The mixed set is present in both views.
    for expected in ["modified.txt", "deleted.txt", "added.txt", "untracked.txt"] {
        assert!(
            status_counts.contains_key(expected),
            "{expected} missing from the working-tree view: {status_counts:?}"
        );
        assert!(
            change_counts.contains_key(expected),
            "{expected} missing from the change-set view: {change_counts:?}"
        );
    }

    // The ignored file is in neither view.
    assert!(
        !status_counts.contains_key("ignored.txt"),
        "the ignored file must not be listed as changed"
    );
    assert!(
        !change_counts.contains_key("ignored.txt"),
        "the ignored file must not be listed as changed"
    );

    // The line counts agree, file for file.
    for (path, counts) in &status_counts {
        assert_eq!(
            change_counts.get(path),
            Some(counts),
            "the two views disagree about {path}: status {counts:?} vs change-set {:?}",
            change_counts.get(path)
        );
    }
    assert_eq!(
        status_counts
            .keys()
            .collect::<std::collections::BTreeSet<_>>(),
        change_counts
            .keys()
            .collect::<std::collections::BTreeSet<_>>(),
        "the two views cover different files"
    );

    // And the counts are the ones libgit2 reports — pinned so a future
    // change to the shared implementation cannot quietly change the UI.
    // "modified.txt" changes one line and appends another: one deletion,
    // two additions.
    assert_eq!(status_counts.get("modified.txt"), Some(&(2, 1)));
    assert_eq!(status_counts.get("deleted.txt"), Some(&(0, 1)));
    assert_eq!(status_counts.get("added.txt"), Some(&(2, 0)));
    assert_eq!(status_counts.get("untracked.txt"), Some(&(1, 0)));
}

///
/// The status walk reports a new file as "added" whatever the index says,
/// while the diff walk distinguishes a staged addition from a loose file.
/// The line counts still agree — that is what the shared implementation
/// guarantees — but the labels are each view's own vocabulary, and the UI
/// shows them as they are.
#[test]
fn the_two_views_keep_their_own_label_for_an_untracked_file() {
    let td = mixed_change_set();
    let path = td.path().to_str().unwrap();

    let working = status_at(path).unwrap();
    let since_head = changed_file_list_at(path, Baseline::BaseRef("HEAD".to_string())).unwrap();

    let status_label = working
        .files
        .iter()
        .find(|entry| entry.path == "untracked.txt")
        .map(|entry| entry.status.as_str());
    let change_label = since_head
        .files
        .iter()
        .find(|entry| entry.path == "untracked.txt")
        .map(|entry| entry.status.as_str());

    assert_eq!(status_label, Some("added"));
    assert_eq!(change_label, Some("untracked"));
}

/// A repository with no commits has no tree to diff against.
///
/// Every file in it reads as an addition against the empty tree — the
/// fallback the working-tree baseline has always used, and the one the
/// line-count path depends on.
#[test]
fn an_unborn_head_falls_back_to_the_empty_tree() {
    let td = TestDir::new("state_unborn_head");
    let root = td.path();
    git2::Repository::init(root).unwrap();
    std::fs::write(root.join("first.txt"), "one\ntwo\n").unwrap();
    std::fs::write(root.join("second.txt"), "three\n").unwrap();

    let state = status_at(root.to_str().unwrap()).unwrap();

    // HEAD is unborn: there is no branch, and the state says so rather than
    // failing.
    let (unborn, branch, short_sha) = head_of(root.to_str().unwrap());
    assert!(unborn);
    assert_eq!(branch, None);
    assert_eq!(short_sha, "");

    // Every file is an addition against the empty tree.
    let counts = counts_by_path(
        &state.files,
        |entry| entry.path.as_str(),
        |entry| (entry.additions, entry.deletions),
    );
    assert_eq!(counts.get("first.txt"), Some(&(2, 0)));
    assert_eq!(counts.get("second.txt"), Some(&(1, 0)));

    // And the summary counts them as additions.
    assert_eq!(state.summary.total, 2);
    assert_eq!(state.summary.added, 2);
    assert_eq!(state.summary.modified, 0);
    assert_eq!(state.summary.deleted, 0);
}

/// An unborn HEAD reads the same through the base-ref baseline.
#[test]
fn an_unborn_head_reads_the_same_through_a_base_ref() {
    let td = TestDir::new("state_unborn_head_base_ref");
    let root = td.path();
    git2::Repository::init(root).unwrap();
    std::fs::write(root.join("only.txt"), "one\ntwo\n").unwrap();

    let state = changed_file_list_at(
        root.to_str().unwrap(),
        Baseline::BaseRef("HEAD".to_string()),
    )
    .unwrap();

    let (unborn, _branch, _short_sha) = head_of(root.to_str().unwrap());
    assert!(unborn);
    let counts = counts_by_path(
        &state.files,
        |entry| entry.path.as_str(),
        |entry| (entry.additions, entry.deletions),
    );
    assert_eq!(counts.get("only.txt"), Some(&(2, 0)));
}

/// A clean repository reports nothing changed, and never reaches the diff.
#[test]
fn a_clean_repository_reports_nothing_changed() {
    let td = TestDir::new("state_clean_repo");
    let root = td.path();
    init_repo_with_commit(root, &[("kept.txt", "content\n")]);

    let state = status_at(root.to_str().unwrap()).unwrap();
    let changed = changed_file_list_at(root.to_str().unwrap(), Baseline::WorkingTree).unwrap();

    assert!(state.files.is_empty());
    assert!(changed.files.is_empty());
    assert_eq!(state.summary.total, 0);
    // HEAD is a real commit here. The branch name depends on the machine's
    // `init.defaultBranch`, so only its presence is pinned.
    let (unborn, branch, short_sha) = head_of(root.to_str().unwrap());
    assert!(!unborn);
    assert!(branch.is_some());
    assert!(!short_sha.is_empty());
}

#[test]
fn summary_only_read_matches_the_list_summary_without_counting_lines() {
    let td = mixed_change_set();
    let path = td.path().to_str().unwrap();

    let list = changed_file_list_at(path, Baseline::BaseRef("HEAD".to_string())).unwrap();
    crate::git::status_stats::status_metrics::take();
    let summary = changed_summary_at(path, Baseline::BaseRef("HEAD".to_string())).unwrap();
    assert_eq!(
        crate::git::status_stats::status_metrics::take(),
        [0, 0, 0],
        "the summary-only read must not walk statuses or count lines"
    );
    assert_eq!(summary, list.summary);
}

#[test]
fn summary_only_read_counts_a_rename_the_same_way_the_list_does() {
    let td = TestDir::new("state_summary_rename");
    let root = td.path();
    init_repo_with_commit(root, &[("before.txt", "one\ntwo\n")]);
    std::fs::rename(root.join("before.txt"), root.join("after.txt")).unwrap();
    let repo = git2::Repository::open(root).unwrap();
    let mut index = repo.index().unwrap();
    index
        .remove_path(std::path::Path::new("before.txt"))
        .unwrap();
    index.add_path(std::path::Path::new("after.txt")).unwrap();
    index.write().unwrap();

    let path = root.to_str().unwrap();
    let list = changed_file_list_at(path, Baseline::BaseRef("HEAD".to_string())).unwrap();
    let summary = changed_summary_at(path, Baseline::BaseRef("HEAD".to_string())).unwrap();
    assert_eq!(summary, list.summary);
    assert_eq!(
        summary,
        super::StatusSummary {
            total: 1,
            added: 0,
            modified: 1,
            deleted: 0,
        },
        "a collapsed rename reads as one modified file in both views"
    );
}

/// The header summary is a fold of the very same list — so the header count
/// and the tree can never disagree.
/// The fold moved here with the rest of the changed-file reads (issue
/// #2527); the test moved with it, unchanged.
#[test]
fn summary_folds_the_changed_files_list() {
    let files = [
        ("a.rs", "added"),
        ("b.rs", "modified"),
        ("c.rs", "deleted"),
        ("d.rs", "untracked"),
    ];
    let summary = summarize_statuses(files.iter().map(|(_, status)| *status));
    assert_eq!(summary.total, 4);
    assert_eq!(summary.added, 2, "added counts new + untracked");
    assert_eq!(summary.modified, 1);
    assert_eq!(summary.deleted, 1);
}

#[test]
fn the_changed_file_list_is_bounded_by_the_ceiling() {
    let td = TestDir::new("state_bounded_list");
    let root = td.path();
    init_repo_with_commit(root, &[("kept.txt", "content\n")]);
    let over = super::MAX_CHANGED_FILES + 5;
    for index in 0..over {
        std::fs::write(root.join(format!("new-{index:05}.txt")), "one\ntwo\n").unwrap();
    }

    let list = changed_file_list_at(root.to_str().unwrap(), Baseline::WorkingTree).unwrap();

    assert_eq!(
        list.total, over,
        "the total counts every changed file, not just the window"
    );
    assert_eq!(
        list.files.len(),
        super::MAX_CHANGED_FILES,
        "the list is capped at the ceiling"
    );
    assert_eq!(
        list.summary.total, over,
        "the summary counts the whole changeset"
    );
    let counted = list
        .files
        .iter()
        .find(|file| file.path == "new-00000.txt")
        .expect("the window covers the first files by path");
    assert_eq!((counted.additions, counted.deletions), (2, 0));
}

#[test]
fn the_status_list_is_bounded_by_the_ceiling() {
    let td = TestDir::new("state_bounded_status");
    let root = td.path();
    init_repo_with_commit(root, &[("kept.txt", "content\n")]);
    let over = super::MAX_CHANGED_FILES + 5;
    for index in 0..over {
        std::fs::write(root.join(format!("new-{index:05}.txt")), "one\ntwo\n").unwrap();
    }

    let list = status_at(root.to_str().unwrap()).unwrap();

    assert_eq!(
        list.total, over,
        "the total counts every changed file, not just the window"
    );
    assert_eq!(
        list.files.len(),
        super::MAX_CHANGED_FILES,
        "the list is capped at the ceiling"
    );
    assert_eq!(
        list.summary.total, over,
        "the summary counts the whole changeset"
    );
    assert!(
        list.files
            .iter()
            .all(|file| (file.additions, file.deletions) == (2, 0)),
        "every row inside the window carries its exact line counts"
    );
}

#[test]
fn commits_since_base_lists_branch_commits_newest_first() {
    let td = TestDir::new("state_commits_since_base");
    let root = td.path();
    let repo = init_repo_with_commit(root, &[("base.txt", "base\n")]);
    let base = repo.head().unwrap().peel_to_commit().unwrap().id();
    repo.reference("refs/remotes/origin/main", base, false, "test")
        .unwrap();
    let first = commit_file(&repo, root, "one.txt", "one\n");
    let second = commit_file(&repo, root, "two.txt", "two\n");

    let list = commits_since_base_at(root.to_str().unwrap(), "origin/main").unwrap();
    assert!(!list.truncated);
    assert_eq!(list.commits.len(), 2);
    assert!(second.to_string().starts_with(&list.commits[0].short_sha));
    assert!(first.to_string().starts_with(&list.commits[1].short_sha));
    assert_eq!(list.commits[0].summary, "more");
    assert!(
        commits_since_base_at(root.to_str().unwrap(), "HEAD")
            .unwrap()
            .commits
            .is_empty(),
        "a base at HEAD has no branch commits"
    );
    assert!(
        commits_since_base_at(root.to_str().unwrap(), "missing-ref")
            .unwrap()
            .commits
            .is_empty(),
        "an unresolvable base cannot attribute commits"
    );
}

#[test]
fn a_moved_file_still_reads_as_one_renamed_row() {
    let td = TestDir::new("state_renamed_file");
    let root = td.path();
    init_repo_with_commit(root, &[("before.txt", "one\ntwo\n")]);

    std::fs::rename(root.join("before.txt"), root.join("after.txt")).unwrap();
    let repo = git2::Repository::open(root).unwrap();
    let mut index = repo.index().unwrap();
    index
        .remove_path(std::path::Path::new("before.txt"))
        .unwrap();
    index.add_path(std::path::Path::new("after.txt")).unwrap();
    index.write().unwrap();

    let list = changed_file_list_at(
        root.to_str().unwrap(),
        Baseline::BaseRef("HEAD".to_string()),
    )
    .unwrap();

    let renamed = list
        .files
        .iter()
        .find(|file| file.status == "renamed")
        .expect("a staged move reads as one renamed row");
    assert_eq!(renamed.path, "after.txt");
    assert_eq!(renamed.old_path.as_deref(), Some("before.txt"));
}

#[test]
fn reading_the_working_tree_leaves_a_stale_index_untouched() {
    let dir = TestDir::new("state_read_only_index");
    let repo = init_repo_with_commit(dir.path(), &[("tracked.txt", "unchanged\n")]);
    let index_path = repo.path().join("index");
    std::fs::File::options()
        .write(true)
        .open(dir.path().join("tracked.txt"))
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000))
        .unwrap();
    let before = std::fs::read(&index_path).unwrap();

    assert!(!primitives::is_dirty(&repo).unwrap());
    assert!(
        std::fs::read(&index_path).unwrap() == before,
        "status wrote the index"
    );

    let mut opts = crate::git::status_stats::diff_options();
    let head = repo.head().unwrap().peel_to_tree().unwrap();
    let diff = repo
        .diff_tree_to_workdir_with_index(Some(&head), Some(&mut opts))
        .unwrap();
    assert_eq!(diff.deltas().len(), 0);
    assert!(
        std::fs::read(&index_path).unwrap() == before,
        "diff wrote the index"
    );
}
