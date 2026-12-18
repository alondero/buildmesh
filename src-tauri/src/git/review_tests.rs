use super::{
    classify_path, review_sort_key, summarize_changed_files, LARGE_REVIEW_FILES, LARGE_REVIEW_LINES,
};
use crate::git::state::{review_changed_file_list_at, Baseline, MAX_CHANGED_FILES};
use crate::models::ReviewGroup;

#[test]
fn paths_classify_into_review_groups_deterministically() {
    let cases = [
        ("src/app.ts", ReviewGroup::Source),
        ("README.md", ReviewGroup::Source),
        ("docs/specs/review.md", ReviewGroup::Source),
        ("package.json", ReviewGroup::Source),
        ("custom.lock", ReviewGroup::Lockfile),
        ("tests/unit/app.test.ts", ReviewGroup::Tests),
        ("src/app.test.tsx", ReviewGroup::Tests),
        ("src-tauri/src/state_tests.rs", ReviewGroup::Tests),
        ("android/app/src/androidTest/AppTest.kt", ReviewGroup::Tests),
        ("src/types/generated/App.ts", ReviewGroup::Generated),
        ("dist/bundle.js", ReviewGroup::Generated),
        ("src/app.generated.ts", ReviewGroup::Generated),
        ("api_pb2.py", ReviewGroup::Generated),
        ("package-lock.json", ReviewGroup::Lockfile),
        ("Cargo.lock", ReviewGroup::Lockfile),
        (
            "tools/__snapshots__/app.test.ts.snap",
            ReviewGroup::Snapshot,
        ),
        ("src/app.test.ts.snap", ReviewGroup::Snapshot),
    ];
    for (path, expected) in cases {
        assert_eq!(classify_path(path), expected, "{path}");
    }
}

#[test]
fn generated_looking_words_in_source_names_do_not_hide_reviewable_code() {
    assert_eq!(classify_path("src/contest.ts"), ReviewGroup::Source);
    assert_eq!(classify_path("src/latest/build.rs"), ReviewGroup::Source);
    assert_eq!(classify_path("build.rs"), ReviewGroup::Source);
}

#[test]
fn group_reasons_explain_the_mechanical_collapse() {
    assert_eq!(ReviewGroup::Generated.reason(), "generated or build output");
    assert_eq!(ReviewGroup::Lockfile.reason(), "dependency lockfile");
    assert_eq!(ReviewGroup::Snapshot.reason(), "recorded test snapshot");
    assert!(ReviewGroup::Generated.is_mechanical());
    assert!(ReviewGroup::Lockfile.is_mechanical());
    assert!(ReviewGroup::Snapshot.is_mechanical());
    assert!(!ReviewGroup::Source.is_mechanical());
    assert!(!ReviewGroup::Tests.is_mechanical());
}

#[test]
fn review_sort_key_orders_source_tests_then_mechanical_groups() {
    let mut paths = vec![
        "Cargo.lock",
        "src/app.test.ts",
        "src/generated/api.ts",
        "src/app.ts",
        "tools/__snapshots__/app.test.ts.snap",
        "README.md",
    ];
    paths.sort_by_key(|path| review_sort_key(path));
    assert_eq!(
        paths,
        vec![
            "README.md",
            "src/app.ts",
            "src/app.test.ts",
            "src/generated/api.ts",
            "Cargo.lock",
            "tools/__snapshots__/app.test.ts.snap",
        ]
    );
}

#[test]
fn review_changed_file_list_orders_the_node_change_set_by_weight() {
    let td = crate::env::test_helpers::TestDir::new("review_order");
    let root = td.path();
    crate::env::test_helpers::init_repo_with_commit(root, &[("README.md", "base\n")]);
    for (path, contents) in [
        ("tests/app.test.ts", "test\n"),
        ("package-lock.json", "{}\n"),
        ("src/generated/api.ts", "export {};\n"),
        ("src/app.ts", "export const app = 1;\n"),
    ] {
        let target = root.join(path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(target, contents).unwrap();
    }

    let list = review_changed_file_list_at(
        root.to_str().unwrap(),
        Baseline::BaseRef("HEAD".to_string()),
    )
    .unwrap();
    let paths: Vec<&str> = list.files.iter().map(|file| file.path.as_str()).collect();
    assert_eq!(
        paths,
        vec![
            "src/app.ts",
            "tests/app.test.ts",
            "src/generated/api.ts",
            "package-lock.json",
        ]
    );
}

#[test]
fn review_window_keeps_source_before_mechanical_files() {
    let td = crate::env::test_helpers::TestDir::new("review_window");
    let root = td.path();
    crate::env::test_helpers::init_repo_with_commit(root, &[("README.md", "base\n")]);
    let generated = root.join("dist");
    std::fs::create_dir_all(&generated).unwrap();
    for index in 0..MAX_CHANGED_FILES {
        std::fs::write(generated.join(format!("asset-{index:05}.js")), "x\n").unwrap();
    }
    let source = root.join("src");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::write(source.join("important.ts"), "export {};\n").unwrap();

    let list = review_changed_file_list_at(
        root.to_str().unwrap(),
        Baseline::BaseRef("HEAD".to_string()),
    )
    .unwrap();
    assert_eq!(list.total, MAX_CHANGED_FILES + 1);
    assert_eq!(list.files.len(), MAX_CHANGED_FILES);
    assert_eq!(list.files[0].path, "src/important.ts");
    assert_eq!(list.files[1].path, "dist/asset-00000.js");
}

#[test]
fn review_summary_separates_reading_from_mechanical_changes() {
    let files = [
        ("src/app.ts", 20, 5),
        ("tests/app.test.ts", 10, 2),
        ("package-lock.json", 500, 50),
        ("src/generated/api.ts", 100, 0),
    ];
    let review = summarize_changed_files(files);
    assert_eq!(review.reading_files, 2);
    assert_eq!(review.reading_additions, 30);
    assert_eq!(review.reading_deletions, 7);
    assert_eq!(review.mechanical_files, 2);
    assert_eq!(review.mechanical_additions, 600);
    assert_eq!(review.mechanical_deletions, 50);
    assert!(!review.suggest_split);
    assert!(review.split_prompt.is_empty());
}

#[test]
fn large_reading_changes_suggest_splitting_and_mechanical_size_does_not() {
    let mechanical: Vec<(String, usize, usize)> = (0..50)
        .map(|index| (format!("package-{index}.lock"), 100, 100))
        .collect();
    let mechanical_summary = summarize_changed_files(
        mechanical
            .iter()
            .map(|(path, additions, deletions)| (path.as_str(), *additions, *deletions)),
    );
    assert!(!mechanical_summary.suggest_split);

    let many_files: Vec<String> = (0..LARGE_REVIEW_FILES)
        .map(|index| format!("src/file-{index}.ts"))
        .collect();
    let many_summary = summarize_changed_files(many_files.iter().map(|path| (path.as_str(), 1, 0)));
    assert!(many_summary.suggest_split);

    let long_file = [(
        "src/huge.ts",
        LARGE_REVIEW_LINES / 2,
        LARGE_REVIEW_LINES / 2,
    )];
    let long_summary = summarize_changed_files(long_file);
    assert!(long_summary.suggest_split);
    assert!(long_summary.split_prompt.contains(&format!(
        "{} {} and {} changed lines",
        long_summary.reading_files,
        if long_summary.reading_files == 1 {
            "file"
        } else {
            "files"
        },
        long_summary.reading_additions + long_summary.reading_deletions
    )));
    assert!(long_summary.split_prompt.is_ascii());
}
