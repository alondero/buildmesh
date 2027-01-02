use super::*;

fn write(root: &Path, path: &str) {
    let file = root.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, path).unwrap();
}

#[test]
fn new_files_come_first_and_ignored_and_deleted_ones_never() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let repo = git2::Repository::init(root).unwrap();
    std::fs::write(root.join(".gitignore"), "target/\n").unwrap();
    for path in ["app/src/a.rs", "app/src/gone.rs", "docs/b.md"] {
        write(root, path);
    }
    let mut index = repo.index().unwrap();
    index
        .add_all(["*"], git2::IndexAddOption::DEFAULT, None)
        .unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let who = git2::Signature::now("t", "t@example.com").unwrap();
    repo.commit(Some("HEAD"), &who, &who, "one", &tree, &[])
        .unwrap();
    std::fs::remove_file(root.join("app/src/gone.rs")).unwrap();
    write(root, "app/src/new.rs");
    write(root, "app/target/out.o");

    let all = project_files(&root.to_string_lossy()).unwrap();
    assert_eq!(
        all,
        ["app/src/new.rs", ".gitignore", "app/src/a.rs", "docs/b.md"]
    );
    let app = project_files(&root.join("app").to_string_lossy()).unwrap();
    assert_eq!(app, ["src/new.rs", "src/a.rs"]);
}

#[test]
fn a_folder_outside_git_is_an_error_not_an_empty_project() {
    let dir = tempfile::tempdir().unwrap();
    assert!(project_files(&dir.path().to_string_lossy()).is_err());
}
