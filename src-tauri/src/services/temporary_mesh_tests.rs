use super::*;
use crate::agent::process::PROCESS_REGISTRY;

fn add_node(mesh: &Mesh) -> i64 {
    db::create_agent_node(db::NewAgentNode {
        mesh_id: mesh.id,
        name: "n",
        path: &mesh.path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "terminal",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap()
    .id
}

fn delete(root: &Path, id: i64) -> Result<(), String> {
    discard_files_in(root, &db::get_mesh_by_id(id).unwrap(), Duration::ZERO)
}

#[test]
fn creates_an_isolated_repository_with_worktrees_off() {
    let _db = db::test_support::isolated();
    let home = tempfile::tempdir().unwrap();
    git2::Repository::init(home.path()).unwrap();
    let root = home.path().join(ROOT_NAME);

    let first = create(&root).unwrap();
    let second = create(&root).unwrap();

    assert!(first.temporary && !first.use_worktree);
    assert_eq!(first.pre_spawn_pool_size, 0);
    assert_ne!(first.path, second.path);
    let repo = git2::Repository::discover(&first.path).unwrap();
    assert_eq!(
        repo.workdir().unwrap().canonicalize().unwrap(),
        Path::new(&first.path).canonicalize().unwrap(),
        "a dotfiles repository in the home folder must not own the temporary mesh"
    );
    assert!(
        !crate::git::health::compute_mesh_health(&repo, &first.base_ref)
            .unwrap()
            .is_drifted
    );
}

#[test]
fn discard_removes_nodes_and_folder() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    std::fs::write(Path::new(&mesh.path).join("a.txt"), "x").unwrap();
    let node = add_node(&mesh);
    crate::agent::process::testing::insert_standin(&PROCESS_REGISTRY, node);

    delete(root.path(), mesh.id).unwrap();

    assert!(
        !PROCESS_REGISTRY.is_alive(&node),
        "the agent must be stopped"
    );
    assert!(!Path::new(&mesh.path).exists());
    assert!(db::list_agent_nodes_by_mesh(mesh.id).unwrap().is_empty());
    delete(root.path(), mesh.id).expect("an already removed folder is not a failure");
}

#[test]
fn discard_refuses_a_folder_outside_the_managed_root() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let nested = root.path().join("a/b");
    std::fs::create_dir_all(&nested).unwrap();
    for path in [
        elsewhere.path().to_path_buf(),
        nested.clone(),
        root.path().to_path_buf(),
        root.path().join("a/.."),
    ] {
        let mesh = db::create_temporary_mesh("x", &path.to_string_lossy()).unwrap();
        delete(root.path(), mesh.id).unwrap_err();
        assert!(path.exists(), "{} must survive", path.display());
    }
}

#[test]
fn discard_refuses_when_another_mesh_lives_inside() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let inner = Path::new(&mesh.path).join("inner");
    std::fs::create_dir(&inner).unwrap();
    db::create_mesh("inner", &inner.to_string_lossy()).unwrap();

    assert!(delete(root.path(), mesh.id).unwrap_err().contains("inner"));
    assert!(inner.exists());
}

#[test]
fn discard_waits_for_a_starting_agent_and_touches_nothing_when_it_does_not_finish() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let node = add_node(&mesh);
    let starting = SpawnInFlightClaim::try_claim(node).unwrap();

    assert!(delete(root.path(), mesh.id)
        .unwrap_err()
        .contains("still starting"));
    assert!(Path::new(&mesh.path).exists());
    assert_eq!(db::list_agent_nodes_by_mesh(mesh.id).unwrap().len(), 1);

    drop(starting);
    delete(root.path(), mesh.id).unwrap();
    assert!(!Path::new(&mesh.path).exists());
}

#[test]
fn discard_proceeds_once_a_starting_agent_finishes() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let starting = SpawnInFlightClaim::try_claim(add_node(&mesh)).unwrap();

    std::thread::scope(|scope| {
        scope.spawn(move || drop(starting));
        discard_files_in(root.path(), &mesh, SPAWN_WAIT).unwrap();
    });

    assert!(!Path::new(&mesh.path).exists());
}

#[cfg(unix)]
#[test]
fn discard_refuses_when_the_inner_mesh_is_spelled_through_a_symlink() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    std::fs::create_dir(Path::new(&mesh.path).join("inner")).unwrap();
    let links = tempfile::tempdir().unwrap();
    let alias = links.path().join("alias");
    std::os::unix::fs::symlink(&mesh.path, &alias).unwrap();
    db::create_mesh("inner", &alias.join("inner").to_string_lossy()).unwrap();

    assert!(delete(root.path(), mesh.id).unwrap_err().contains("inner"));
    assert!(Path::new(&mesh.path).join("inner").exists());
}

#[cfg(unix)]
#[test]
fn discard_refuses_when_a_missing_inner_mesh_is_spelled_through_a_symlink() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let links = tempfile::tempdir().unwrap();
    let alias = links.path().join("alias");
    std::os::unix::fs::symlink(&mesh.path, &alias).unwrap();
    db::create_mesh("inner", &alias.join("missing").to_string_lossy()).unwrap();

    let answer = delete(root.path(), mesh.id);

    assert!(Path::new(&mesh.path).exists(), "{answer:?}");
    assert!(answer.unwrap_err().contains("\"inner\""));
}

#[cfg(unix)]
#[test]
fn discard_refuses_when_the_inner_mesh_is_a_link_to_a_missing_subfolder() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    let links = tempfile::tempdir().unwrap();
    let alias = links.path().join("alias");
    std::os::unix::fs::symlink(Path::new(&mesh.path).join("missing"), &alias).unwrap();
    db::create_mesh("inner", &alias.to_string_lossy()).unwrap();

    let answer = delete(root.path(), mesh.id);

    assert!(Path::new(&mesh.path).exists(), "{answer:?}");
    assert!(answer.unwrap_err().contains("\"inner\""));
}

#[test]
fn deleting_a_kept_mesh_leaves_its_folder() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = create(root.path()).unwrap();
    assert_eq!(db::keep_mesh(mesh.id).unwrap(), 1);

    crate::commands::mesh::delete_mesh_inner(mesh.id).unwrap();

    assert!(Path::new(&mesh.path).exists());
    assert!(db::get_mesh_by_id(mesh.id).is_err());
}

#[test]
fn a_failed_discard_keeps_the_mesh_for_a_retry() {
    let _db = db::test_support::isolated();
    let elsewhere = tempfile::tempdir().unwrap();
    let mesh = db::create_temporary_mesh("x", &elsewhere.path().to_string_lossy()).unwrap();

    crate::commands::mesh::delete_mesh_inner(mesh.id).unwrap_err();

    assert!(db::get_mesh_by_id(mesh.id).unwrap().temporary);
}

#[test]
fn a_temporary_mesh_never_takes_over_an_existing_mesh() {
    let _db = db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let kept = create(root.path()).unwrap();
    db::keep_mesh(kept.id).unwrap();
    std::fs::remove_dir_all(&kept.path).unwrap();

    assert!(db::create_temporary_mesh(&kept.name, &kept.path).is_err());

    let after = db::get_mesh_by_id(kept.id).unwrap();
    assert!(!after.temporary);
    assert_eq!(db::list_meshes().unwrap().len(), 1);
}

fn git(dir: &Path, args: &[&str]) {
    let output = crate::process_util::git_command()
        .args([
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?}: {output:?}");
}

fn target(home: &Path, source: &str) -> CloneTarget {
    CloneTarget {
        url: home.join(source).to_string_lossy().to_string(),
        repo: "widget".to_string(),
    }
}

struct Cloned {
    _db: db::test_support::IsolatedDbGuard,
    home: tempfile::TempDir,
    root: PathBuf,
    mesh: Mesh,
}

impl Cloned {
    fn new() -> Self {
        let _db = db::test_support::isolated();
        let home = tempfile::tempdir().unwrap();
        let seed = home.path().join("seed");
        std::fs::create_dir(&seed).unwrap();
        git(&seed, &["init", "-q", "-b", "trunk"]);
        std::fs::write(seed.join("README.md"), "hello\n").unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["commit", "-qm", "init"]);
        git(
            home.path(),
            &["clone", "-q", "--bare", "seed", "origin.git"],
        );
        let root = home.path().join(ROOT_NAME);
        let mesh = create_clone(&root, &target(home.path(), "origin.git")).unwrap();
        crate::agent::spawn::inject_attention_hook(Path::new(&mesh.path)).unwrap();
        Self {
            _db,
            home,
            root,
            mesh,
        }
    }

    fn folder(&self) -> &Path {
        Path::new(&self.mesh.path)
    }

    fn at_risk(&self) -> (bool, bool) {
        let safety = crate::git::worktree::clone_safety(&self.mesh.path);
        (safety.has_uncommitted, safety.has_unpushed)
    }
}

fn commit(dir: &Path) {
    std::fs::write(dir.join("fix.txt"), "fix").unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "fix"]);
}

#[test]
fn a_clone_is_a_temporary_mesh_on_the_default_branch() {
    let clone = Cloned::new();
    let mesh = &clone.mesh;

    assert!(mesh.temporary && mesh.discard_on_close && !mesh.use_worktree);
    assert_eq!(
        (mesh.name.as_str(), mesh.base_ref.as_str()),
        ("widget", "origin/trunk")
    );
    assert!(clone.folder().join("README.md").exists());
    let second = create_clone(&clone.root, &target(clone.home.path(), "origin.git")).unwrap();
    assert_ne!(mesh.path, second.path, "a repository can be cloned twice");

    delete(&clone.root, mesh.id).unwrap();
    assert!(!clone.folder().exists());
    assert!(Path::new(&second.path).exists());
}

#[test]
fn a_failed_clone_leaves_no_folder_and_no_mesh() {
    let _db = db::test_support::isolated();
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join(ROOT_NAME);

    let error = create_clone(&root, &target(home.path(), "missing.git")).unwrap_err();

    assert!(error.contains("git clone failed"), "{error}");
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
    assert!(db::list_meshes().unwrap().is_empty());
}

#[test]
fn only_the_last_agent_of_a_temporary_clone_discards_it() {
    let clone = Cloned::new();
    let first = add_node(&clone.mesh);
    let safety = clone_close_safety(first).unwrap().unwrap();
    assert_eq!(safety.worktree_path.as_deref(), Some(&*clone.mesh.path));

    let second = add_node(&clone.mesh);
    assert!(clone_close_safety(first).unwrap().is_none());
    crate::services::agent_node::close(second, false).unwrap();
    assert!(clone_close_safety(second).unwrap().is_none());
    assert!(clone_close_safety(first).unwrap().is_some());

    db::keep_mesh(clone.mesh.id).unwrap();
    assert!(clone_close_safety(first).unwrap().is_none());
    let scratch = create(&clone.root).unwrap();
    assert!(clone_close_safety(add_node(&scratch)).unwrap().is_none());
}

#[test]
fn a_pushed_clone_has_nothing_at_risk() {
    let clone = Cloned::new();
    assert_eq!(
        clone.at_risk(),
        (false, false),
        "the injected attention hook must not count as work"
    );

    git(clone.folder(), &["checkout", "-qb", "fix/typo"]);
    commit(clone.folder());
    assert_eq!(clone.at_risk(), (false, true));

    git(clone.folder(), &["push", "-q", "origin", "fix/typo"]);
    assert_eq!(clone.at_risk(), (false, false));
}

#[test]
fn uncommitted_files_are_at_risk() {
    let clone = Cloned::new();
    std::fs::write(clone.folder().join("new.txt"), "x").unwrap();
    assert_eq!(clone.at_risk(), (true, false));
}

#[test]
fn a_stash_is_at_risk() {
    let clone = Cloned::new();
    std::fs::write(clone.folder().join("README.md"), "changed").unwrap();
    git(clone.folder(), &["stash", "-q"]);
    assert_eq!(clone.at_risk(), (false, true));
}

#[test]
fn an_unpushed_branch_that_is_not_checked_out_is_at_risk() {
    let clone = Cloned::new();
    git(clone.folder(), &["checkout", "-qb", "side"]);
    commit(clone.folder());
    git(clone.folder(), &["checkout", "-q", "trunk"]);
    assert_eq!(clone.at_risk(), (false, true));
}

#[test]
fn work_in_a_linked_worktree_is_at_risk() {
    let clone = Cloned::new();
    let linked = clone.home.path().join("linked");
    git(
        clone.folder(),
        &[
            "worktree",
            "add",
            "-q",
            "--detach",
            linked.to_str().unwrap(),
        ],
    );
    assert_eq!(clone.at_risk(), (false, false));
    std::fs::write(linked.join("new.txt"), "x").unwrap();
    assert_eq!(clone.at_risk(), (true, false));
    commit(&linked);
    assert_eq!(clone.at_risk(), (false, true));
}

#[test]
fn an_unreadable_clone_is_at_risk_and_a_missing_one_is_not() {
    let clone = Cloned::new();
    std::fs::remove_dir_all(clone.folder().join(".git")).unwrap();
    assert_eq!(clone.at_risk(), (true, true));
    std::fs::remove_dir_all(clone.folder()).unwrap();
    assert_eq!(clone.at_risk(), (false, false));
}

fn with_submodule(clone: &Cloned) -> PathBuf {
    let source = clone.home.path().join("origin.git");
    git(
        clone.folder(),
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            source.to_str().unwrap(),
            "lib",
        ],
    );
    git(clone.folder(), &["commit", "-qm", "add lib"]);
    push_without_submodules(clone);
    clone.folder().join("lib")
}

fn push_without_submodules(clone: &Cloned) {
    git(
        clone.folder(),
        &["push", "-q", "--recurse-submodules=no", "origin", "trunk"],
    );
}

#[test]
fn a_submodule_commit_is_at_risk_when_only_the_parent_was_pushed() {
    let clone = Cloned::new();
    let lib = with_submodule(&clone);
    assert_eq!(clone.at_risk(), (false, false));

    git(&lib, &["checkout", "-qb", "lib-fix"]);
    commit(&lib);
    git(clone.folder(), &["add", "lib"]);
    git(clone.folder(), &["commit", "-qm", "bump lib"]);
    push_without_submodules(&clone);
    assert_eq!(clone.at_risk(), (false, true));

    git(&lib, &["push", "-q", "origin", "lib-fix"]);
    assert_eq!(clone.at_risk(), (false, false));
}

#[test]
fn an_unpushed_side_branch_in_a_submodule_is_at_risk() {
    let clone = Cloned::new();
    let lib = with_submodule(&clone);
    git(&lib, &["checkout", "-qb", "side"]);
    commit(&lib);
    git(&lib, &["checkout", "-q", "trunk"]);
    assert_eq!(clone.at_risk(), (false, true));

    git(clone.folder(), &["submodule", "deinit", "-f", "lib"]);
    assert!(clone.at_risk().1, "deinit keeps the submodule's commits");
}

#[test]
fn a_submodule_that_was_never_checked_out_has_nothing_at_risk() {
    let clone = Cloned::new();
    with_submodule(&clone);
    let fresh = create_clone(&clone.root, &target(clone.home.path(), "origin.git")).unwrap();
    let safety = crate::git::worktree::clone_safety(&fresh.path);
    assert!(!safety.has_uncommitted && !safety.has_unpushed);
}
