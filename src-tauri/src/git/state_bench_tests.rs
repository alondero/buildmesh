use std::time::{Duration, Instant};

use super::changed_file_list_at;
use super::Baseline;
use crate::env::test_helpers::{init_repo_with_commit, TestDir};

fn changeset_size() -> usize {
    std::env::var("BUILDMESH_CHANGED_FILES_BENCH")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(20_000)
}

#[test]
#[ignore = "run with cargo test --lib git::state::bench -- --ignored --nocapture"]
fn a_large_changeset_reads_within_a_bounded_budget() {
    let files = changeset_size();
    let td = TestDir::new("state_bench_large_changeset");
    let root = td.path();
    init_repo_with_commit(root, &[("kept.txt", "content\n")]);
    std::fs::create_dir_all(root.join("generated")).unwrap();
    for index in 0..files {
        std::fs::write(
            root.join(format!("generated/file-{index:05}.txt")),
            "one\ntwo\n",
        )
        .unwrap();
    }

    let path = root.to_str().unwrap();
    let repo = git2::Repository::open(root).unwrap();
    let base_ref = crate::git::primitives::head_branch_name(&repo).unwrap();
    drop(repo);

    let started = Instant::now();
    let list = changed_file_list_at(path, Baseline::BaseRef(base_ref)).unwrap();
    let elapsed = started.elapsed();

    println!(
        "CHANGED_FILES_BENCH files={files} rows={} total={} elapsed_ms={:.1}",
        list.files.len(),
        list.total,
        elapsed.as_secs_f64() * 1000.0
    );

    assert_eq!(list.total, files);
    assert_eq!(list.files.len(), super::MAX_CHANGED_FILES);
    let counted = list
        .files
        .iter()
        .find(|file| file.path == "generated/file-00000.txt")
        .expect("the window covers the first files by path");
    assert_eq!((counted.additions, counted.deletions), (2, 0));
    let budget = Duration::from_secs(5);
    assert!(
        elapsed < budget,
        "the bounded read of {files} files took {:.1}s, over its {:.1}s budget",
        elapsed.as_secs_f64(),
        budget.as_secs_f64()
    );
}
