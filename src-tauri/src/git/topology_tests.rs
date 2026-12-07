use std::path::Path;

use crate::env::test_helpers::{init_repo_with_commit, TestDir};

fn entry_count(cache: &super::TopologyCache) -> usize {
    cache.inner.lock().unwrap().entries.len()
}

fn remove_loose_object(repo: &git2::Repository, oid: git2::Oid) {
    let hex = oid.to_string();
    let (prefix, rest) = hex.split_at(2);
    let path = repo.commondir().join("objects").join(prefix).join(rest);
    std::fs::remove_file(&path).unwrap_or_else(|error| {
        panic!(
            "test-created loose object {} should be removable: {}",
            path.display(),
            error
        )
    });
}

fn commit_file(repo: &git2::Repository, root: &Path, file: &str, contents: &str) -> git2::Oid {
    std::fs::write(root.join(file), contents).unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new(file)).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let parent = repo.head().unwrap().peel_to_commit().unwrap();
    let sig = git2::Signature::now("test", "test@example.com").unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "next", &tree, &[&parent])
        .unwrap()
}

#[test]
fn topology_cache_memoizes_immutable_ahead_behind_pairs() {
    let td = TestDir::new("topology-cache");
    let repo = init_repo_with_commit(td.path(), &[("file.txt", "one\n")]);
    let base = repo.head().unwrap().peel_to_commit().unwrap().id();
    let next = commit_file(&repo, td.path(), "file.txt", "two\n");
    let cache = super::TopologyCache::default();

    assert_eq!(cache.ahead_behind(&repo, next, base).unwrap(), (1, 0));
    assert_eq!(entry_count(&cache), 1);

    remove_loose_object(&repo, next);
    drop(repo);
    let reopened = git2::Repository::open(td.path()).unwrap();
    assert_eq!(cache.ahead_behind(&reopened, next, base).unwrap(), (1, 0));
    assert_eq!(
        entry_count(&cache),
        1,
        "the second read of the same immutable commit pair reuses the cached walk"
    );
}

#[test]
fn topology_cache_keys_by_commit_pair_so_branch_moves_are_fresh() {
    let td = TestDir::new("topology-cache-moving-branch");
    let repo = init_repo_with_commit(td.path(), &[("file.txt", "one\n")]);
    let base = repo.head().unwrap().peel_to_commit().unwrap().id();
    let next = commit_file(&repo, td.path(), "file.txt", "two\n");
    let newest = commit_file(&repo, td.path(), "file.txt", "three\n");
    let cache = super::TopologyCache::default();

    assert_eq!(cache.ahead_behind(&repo, next, base).unwrap(), (1, 0));
    assert_eq!(cache.ahead_behind(&repo, newest, base).unwrap(), (2, 0));
    assert_eq!(
        entry_count(&cache),
        2,
        "a moved branch has a new object-ID pair and is not served the old distance"
    );
}

#[test]
fn topology_cache_does_not_keep_shallow_results_after_the_repo_is_deepened() {
    let td = TestDir::new("topology-cache-shallow-deepen");
    let repo = init_repo_with_commit(
        td.path(),
        &[(
            "file.txt", "one
",
        )],
    );
    let base = repo.head().unwrap().peel_to_commit().unwrap().id();
    let next = commit_file(
        &repo,
        td.path(),
        "file.txt",
        "two
",
    );
    let cache = super::TopologyCache::default();

    std::fs::write(
        repo.commondir().join("shallow"),
        format!(
            "{}
",
            next
        ),
    )
    .unwrap();
    drop(repo);
    let shallow_repo = git2::Repository::open(td.path()).unwrap();
    let shallow = cache.ahead_behind(&shallow_repo, next, base).unwrap();
    assert_eq!(
        shallow,
        (1, 1),
        "git2 reports the shallow boundary as topology"
    );

    drop(shallow_repo);
    std::fs::remove_file(td.path().join(".git").join("shallow")).unwrap();
    let reopened = git2::Repository::open(td.path()).unwrap();
    assert_eq!(
        cache.ahead_behind(&reopened, next, base).unwrap(),
        (1, 0),
        "deepening the repository must be read as a fresh topology walk"
    );
}
