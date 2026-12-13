//! Tests for the mesh command layer: the clone destination guard, git's
//! error-line extraction, and the end-to-end clone orchestration driven against
//! a local fixture repository.
//!
//! The clone tests install a private database for their own thread with
//! [`crate::db::test_support::isolated`], so they no longer serialise on a
//! module lock and no longer need `--test-threads=1` (issue #2048).

#[cfg(test)]
mod tests {
    use crate::commands::mesh::{
        can_cut_worktrees_blocking, clone_target_into_mesh, first_error_line,
        resolve_clone_destination,
    };
    use crate::services::github::CloneTarget;

    /// Install this test's private database and hand back the guard the test
    /// body holds for its remaining statements.
    fn ensure_db() -> crate::db::test_support::IsolatedDbGuard {
        crate::db::test_support::isolated()
    }

    /// Run `git` through the shared no-prompt wrapper; true on success. Using the
    /// wrapper (rather than a bare spawn) also keeps the CI inline-spawn guard
    /// quiet and gives the fixture the same env production git runs under.
    fn run_git(dir: &std::path::Path, args: &[&str]) -> bool {
        crate::process_util::git_command()
            .args(args)
            .current_dir(dir)
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    /// A local source repository with one commit on a `trunk` branch —
    /// deliberately *not* `main`, so the base-ref assertion below proves the ref
    /// is resolved from the clone rather than hardcoded to `origin/main`.
    fn fixture_source_repo(dir: &std::path::Path) {
        assert!(run_git(dir, &["init", "-q"]), "git init");
        assert!(
            run_git(dir, &["symbolic-ref", "HEAD", "refs/heads/trunk"]),
            "point HEAD at trunk"
        );
        std::fs::write(dir.join("README.md"), "hello\n").unwrap();
        assert!(run_git(dir, &["add", "."]), "git add");
        assert!(
            run_git(
                dir,
                &[
                    "-c",
                    "user.email=test@buildmesh.local",
                    "-c",
                    "user.name=Buildmesh Test",
                    "commit",
                    "-q",
                    "-m",
                    "init",
                ],
            ),
            "git commit"
        );
    }

    #[test]
    fn resolve_clone_destination_rejects_a_missing_parent() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("nope");

        let err = resolve_clone_destination(&missing.to_string_lossy(), "buildmesh")
            .expect_err("a missing parent folder must be rejected");
        assert!(err.contains("does not exist"), "unexpected error: {err}");
    }

    #[test]
    fn resolve_clone_destination_rejects_an_occupied_destination() {
        let temp = tempfile::tempdir().unwrap();
        let dest = temp.path().join("buildmesh");
        std::fs::create_dir(&dest).unwrap();
        std::fs::write(dest.join("README.md"), "existing").unwrap();

        let err = resolve_clone_destination(&temp.path().to_string_lossy(), "buildmesh")
            .expect_err("a non-empty destination must be rejected");
        assert!(err.contains("already exists"), "unexpected error: {err}");
    }

    /// A regular *file* at the destination is not a directory, so `read_dir`
    /// fails — the guard must not read that failure as "empty" and wave the clone
    /// through into a guaranteed `git clone` error.
    #[test]
    fn resolve_clone_destination_rejects_a_file_at_the_destination() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("buildmesh"), "not a directory").unwrap();

        let err = resolve_clone_destination(&temp.path().to_string_lossy(), "buildmesh")
            .expect_err("an existing file must be rejected, not treated as an empty dir");
        assert!(
            err.contains("A file already exists"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn resolve_clone_destination_allows_a_fresh_or_empty_destination() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().to_string_lossy().to_string();

        let (fresh, existed) = resolve_clone_destination(&parent, "buildmesh").unwrap();
        assert_eq!(fresh, temp.path().join("buildmesh"));
        assert!(
            !existed,
            "a not-yet-created destination must report existed=false"
        );

        // git clones into a pre-existing *empty* directory, so that must pass too.
        std::fs::create_dir(&fresh).unwrap();
        let (same, existed) = resolve_clone_destination(&parent, "buildmesh").unwrap();
        assert_eq!(same, fresh);
        assert!(
            existed,
            "an empty pre-existing destination must report existed=true"
        );
    }

    #[test]
    fn first_error_line_prefers_gits_fatal_line_over_progress_chatter() {
        // The real shape of a failed `git clone`: progress chatter lands on
        // stderr before the fatal line, so the first line is the useless one.
        let stderr = "Cloning into 'buildmesh'...\n\
                      remote: Repository not found.\n\
                      fatal: repository 'https://github.com/owner/buildmesh.git/' not found\n";
        assert_eq!(
            first_error_line(stderr),
            Some("fatal: repository 'https://github.com/owner/buildmesh.git/' not found")
        );
    }

    #[test]
    fn first_error_line_prefers_an_error_line_else_the_last_line() {
        assert_eq!(
            first_error_line("Cloning into 'x'...\nerror: remote not found\nhelp: see docs\n"),
            Some("error: remote not found")
        );
        // No `fatal:`/`error:` marker — the last non-empty line beats the first.
        assert_eq!(
            first_error_line("Cloning into 'x'...\nwarning: retrying\n"),
            Some("warning: retrying")
        );
        assert_eq!(first_error_line(""), None);
        assert_eq!(first_error_line("  \n\n"), None);
    }

    /// Drives the whole orchestration for real — destination guard, `git clone`
    /// through the shared wrapper, default-branch resolution, the mesh row, and
    /// the colour/hook finisher — against a local fixture repository. Uses the
    /// [`clone_target_into_mesh`] seam because `parse_clone_input` (rightly) only
    /// admits github.com URLs, which no offline test can reach.
    #[test]
    fn clone_target_into_mesh_clones_locally_and_resolves_the_default_branch() {
        let _db = ensure_db();

        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir(&source).unwrap();
        fixture_source_repo(&source);

        let parent = temp.path().join("parent");
        std::fs::create_dir(&parent).unwrap();

        let target = CloneTarget {
            url: source.to_string_lossy().to_string(),
            repo: "fixture-repo".to_string(),
        };

        let mesh = clone_target_into_mesh(&target, &parent.to_string_lossy(), None)
            .expect("cloning a local fixture repository must succeed");

        assert_eq!(mesh.name, "fixture-repo");
        assert_eq!(
            std::path::PathBuf::from(&mesh.path),
            parent.join("fixture-repo")
        );
        // `trunk` is the source's default branch, so a hardcoded `origin/main`
        // would fail here.
        assert_eq!(mesh.base_ref, "origin/trunk");
        assert_eq!(
            crate::db::get_mesh_by_id(mesh.id).unwrap().base_ref,
            "origin/trunk"
        );
        assert!(
            parent.join("fixture-repo").join("README.md").exists(),
            "the cloned working tree should be on disk"
        );
    }

    /// The failure half of the same path: git's real diagnostic reaches the
    /// caller and the partial tree is cleared, so the obvious retry is not
    /// blocked by the collision guard.
    #[test]
    fn clone_target_into_mesh_reports_gits_error_and_leaves_no_partial_tree() {
        let _db = ensure_db();

        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().join("parent");
        std::fs::create_dir(&parent).unwrap();
        let nowhere = temp.path().join("nowhere");

        let target = CloneTarget {
            url: nowhere.to_string_lossy().to_string(),
            repo: "ghost-repo".to_string(),
        };

        let err = clone_target_into_mesh(&target, &parent.to_string_lossy(), None)
            .expect_err("cloning a missing repository must fail");

        assert!(err.contains("git clone failed"), "unexpected error: {err}");
        assert!(
            !parent.join("ghost-repo").exists(),
            "a failed clone must not leave a partial tree behind"
        );
    }

    #[test]
    fn can_cut_worktrees_answers_what_creation_will_decide() {
        let temp = tempfile::tempdir().unwrap();

        let plain = temp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        assert!(
            !can_cut_worktrees_blocking(&plain.to_string_lossy()),
            "a folder outside any working tree cannot cut worktrees"
        );

        let missing = temp.path().join("missing");
        assert!(
            !can_cut_worktrees_blocking(&missing.to_string_lossy()),
            "a missing folder cannot cut worktrees"
        );

        let bare = temp.path().join("bare.git");
        std::fs::create_dir(&bare).unwrap();
        assert!(run_git(&bare, &["init", "-q", "--bare"]), "git init --bare");
        assert!(
            !can_cut_worktrees_blocking(&bare.to_string_lossy()),
            "a bare repository cannot cut worktrees"
        );

        let repo = temp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        fixture_source_repo(&repo);
        assert!(
            can_cut_worktrees_blocking(&repo.to_string_lossy()),
            "a working repository can cut worktrees"
        );
        let sub = repo.join("packages").join("app");
        std::fs::create_dir_all(&sub).unwrap();
        assert!(
            can_cut_worktrees_blocking(&sub.to_string_lossy()),
            "a subfolder of a working repository resolves to that repository"
        );
    }

    #[test]
    fn a_mesh_created_from_an_asked_folder_keeps_the_asked_answer() {
        let _db = ensure_db();

        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        fixture_source_repo(&repo);
        let plain = temp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();

        for (path, asked) in [(&repo, true), (&plain, false)] {
            let path_str = path.to_string_lossy().to_string();
            assert_eq!(can_cut_worktrees_blocking(&path_str), asked);
            let mesh = crate::commands::mesh::create_mesh_blocking("asked", &path_str, None)
                .expect("creating a mesh over a readable folder must succeed");
            assert_eq!(
                mesh.use_worktree, asked,
                "the created row must carry the answer the dialog was given for {path_str}"
            );
        }
    }

    #[test]
    fn a_mesh_over_a_folder_without_a_repository_boots_with_worktrees_off() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-create-plain-folder");
        assert!(
            git2::Repository::discover(td.path()).is_err(),
            "fixture precondition: temp dir must not sit inside a git repository"
        );

        let mesh =
            crate::commands::mesh::create_mesh_blocking("plain", td.path().to_str().unwrap(), None)
                .expect("create mesh over a plain folder");

        assert!(
            !mesh.use_worktree,
            "a folder with no repository cannot back a Worktree Node"
        );
        assert_eq!(mesh.pre_spawn_pool_size, 0);
        assert!(!crate::db::get_mesh_by_id(mesh.id).unwrap().use_worktree);
    }

    #[test]
    fn a_mesh_over_a_repository_boots_with_worktrees_on() {
        let _db = ensure_db();
        let td = crate::env::test_helpers::TestDir::new("mesh-create-repo");
        crate::env::test_helpers::init_repo_with_commit(td.path(), &[("file.txt", "repository\n")]);

        let mesh =
            crate::commands::mesh::create_mesh_blocking("repo", td.path().to_str().unwrap(), None)
                .expect("create mesh over a repository");

        assert!(mesh.use_worktree);
        assert_eq!(mesh.pre_spawn_pool_size, 1);
    }

    #[test]
    fn deleting_a_mesh_retires_every_cascaded_nodes_channel() {
        let _db = ensure_db();
        let (_, last) = crate::db::test_support::installed_node_id_range().unwrap();
        let node_ids: Vec<i64> = (last - 2..=last).collect();
        let mesh_id = {
            let mesh =
                crate::db::create_mesh("cascade", "C:/buildmesh-cascade").expect("create_mesh");
            let conn = crate::db::write_conn();
            for id in &node_ids {
                conn.execute(
                    "INSERT INTO agent_nodes (id, mesh_id, name, path, status) \
                     VALUES (?1, ?2, ?3, ?4, 'idle')",
                    (
                        id,
                        mesh.id,
                        format!("cascade-{id}"),
                        format!("C:/buildmesh-cascade/{id}"),
                    ),
                )
                .expect("seed node with an explicit id");
            }
            mesh.id
        };
        for id in &node_ids {
            crate::http::ws::ensure_pty_channel(*id);
            crate::http::ws::send_pty_output(*id, b"live");
        }
        assert!(
            node_ids
                .iter()
                .all(|id| !crate::http::ws::get_pty_history(*id).is_empty()),
            "every seeded node must start with a channel and history"
        );

        crate::commands::mesh::delete_mesh_inner(mesh_id).expect("mesh delete should succeed");

        for id in &node_ids {
            crate::http::ws::ensure_pty_channel(*id);
            crate::http::ws::send_pty_output(*id, b"after the delete");
            assert!(
                crate::http::ws::get_pty_history(*id).is_empty(),
                "a cascaded node must not keep a PTY channel after its mesh is gone"
            );
            assert!(
                matches!(
                    crate::http::ws::subscribe_pty(*id).try_recv(),
                    Err(tokio::sync::broadcast::error::TryRecvError::Closed)
                ),
                "a cascaded node must be fenced, not handed a fresh channel"
            );
        }
    }
}
