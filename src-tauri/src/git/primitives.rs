//! Low-level git2 helpers, private to the `git` module.
//!
//! Each helper takes an already-open `&Repository` (or an OID pair) and returns
//! a `Result`/`Option` — deliberately **not** a bare `bool`. The previous
//! per-module copies disagreed on their error fallback: the sync and close
//! *gates* failed closed (treat an unreadable repo as dirty/risky, don't lose
//! work), while the *display* paths failed open (treat it as clean). Returning
//! the raw computation keeps that choice at the call site — gates use
//! `.unwrap_or(true)`, display uses `.unwrap_or(false)` — instead of baking one
//! direction into a shared helper and silently breaking the other.
//!
//! Every helper that takes a repository handle is `pub(crate)`: the raw
//! `Repository` stays inside `git/`. Callers outside this module ask for
//! what they need through [`super::state`] — a baseline, a branch, a
//! changed-file list — instead of opening a repository themselves (issue
//! #2526). The one public helper is a pure path comparison, which carries
//! no handle.

use std::collections::{BTreeSet, HashMap};

use crate::env::to_host_path;
use git2::{Oid, Repository, StatusOptions};

/// Discover the nearest repository using the host-readable spelling. Source
/// folder callers that need the Git root use `project::resolve`; owned checkout
/// validation uses exact `Repository::open` to avoid discovering an ancestor.
pub(crate) fn open_at(path: &str) -> Result<Repository, git2::Error> {
    super::project::open(path)
}

pub(crate) fn status_options() -> StatusOptions {
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .update_index(false);
    opts
}

/// Whether the working tree has any non-ignored change (modified, staged,
/// untracked, deleted, renamed). The canonical dirty check.
///
/// We filter only on [`is_ignored_entry`]. A previous copy also excluded
/// `Status::CURRENT`, but `StatusOptions` here never sets `include_unmodified`,
/// so libgit2 never emits a `CURRENT` entry — the extra clause was a no-op.
///
/// **Semantically distinct consumers:**
/// - [`is_dirty`] is the *strict* gate: any non-ignored change is dirty. Use
///   it for data-safety decisions (worktree close, base restore) where
///   hiding any real work risks silent data loss.
/// - [`dirty_paths_mirrors_git_status`] (private) is the `git status`-parity
///   path set: it additionally honours
///   `submodule.<path>.ignore = {dirty,all,untracked}` from `.git/config`,
///   mirroring what `git status` reports. Its only consumer is
///   [`ff_pull_blockers`], the sync-time ff-pull gate (`do_sync` Step 5),
///   where a submodule's WT edits being hidden matches the user's mental
///   model.
///   Note: `commands/prune.rs` reads this kind of dirty signal too, but as a
///   UI badge (with `.unwrap_or(false)`), not a gate; that call site is fine
///   either way and intentionally stays on the strict helper today.
pub(crate) fn is_dirty(repo: &Repository) -> Result<bool, git2::Error> {
    let mut opts = status_options();
    Ok(repo
        .statuses(Some(&mut opts))?
        .iter()
        .any(|e| !is_ignored_entry(repo, &e)))
}

/// Whether a status entry's ignore verdict should count as ignored, with one
/// documented exception: an untracked Windows **directory junction**.
///
/// This is the one ignore verdict for the `repo.statuses()` walkers:
/// [`is_dirty`], [`dirty_paths_mirrors_git_status`], and the Probe panel's
/// changed-file list and summary in `commands::git`. They read the same libgit2
/// answer, so they all showed the same phantom file before.
///
/// libgit2's status walker does not resolve a reparse point when deciding
/// whether an untracked path is a directory, so a directory-only rule does not
/// match it. Measured against a live `mklink /J` worktree: `git status
/// --porcelain` was empty while libgit2 reported `WT_NEW src-tauri/target` and
/// `WT_NEW plaindir`, both with the ignore bit clear, under the anchored
/// `/target/` and unanchored `plaindir/` rules respectively. The no-slash
/// junction in the same tree was correctly ignored, which is why the rules
/// carrying no trailing slash did not show the defect. Junctioning
/// `src-tauri/target` at the main checkout's cargo cache is the natural
/// extension of the `node_modules` junction `CLAUDE.md` points at for a fresh
/// worktree, and it saves a ~5 minute rebuild — so every circuit wrap-up
/// verification called a clean worktree dirty and sent the agent a correction it
/// could not satisfy (issue #2193).
///
/// [`Repository::is_path_ignored`] resolves the reparse point, so it applies
/// the directory-only rule correctly; one extra query per junction restores
/// parity. Windows-only by construction: there a reparse point carrying
/// `FILE_ATTRIBUTE_DIRECTORY` is a directory for ignore purposes, so the
/// reparse check has to be the entry point. On Unix there is no reparse
/// concept, so this leaves libgit2's verdict exactly as it found it rather
/// than second-guessing a platform it cannot measure here.
pub(crate) fn is_ignored_entry(repo: &Repository, entry: &git2::StatusEntry) -> bool {
    if entry.status().is_ignored() {
        return true;
    }
    // Only an untracked path can be a junction standing in for an ignored
    // directory. A modified tracked path is dirt whatever the ignore rules say.
    if !entry.status().is_wt_new() {
        return false;
    }
    let Ok(path) = entry.path() else {
        return false;
    };
    let Some(workdir) = repo.workdir() else {
        return false;
    };
    if !is_directory_reparse_point(&workdir.join(path)) {
        return false;
    }
    // An unreadable ignore stack leaves the entry dirty — the direction every
    // caller already assumes for an unreadable status.
    repo.is_path_ignored(path).unwrap_or(false)
}

/// Whether `path` is a reparse point that resolves to a directory: `mklink /J`,
/// or the directory symlink Windows 10+ can create without Developer Mode.
/// Both carry `FILE_ATTRIBUTE_DIRECTORY`, which is what makes git treat them
/// as directories when it matches ignore rules.
///
/// Requires *both* attributes deliberately. The point of the guard is the
/// directory-only rule, and a `dir/` rule says nothing about a *file* of the
/// same name — a symlink to a file carries `REPARSE_POINT` without
/// `DIRECTORY`, so widening the check past the directory bit would extend the
/// rule to paths it was never written for.
#[cfg(target_os = "windows")]
fn is_directory_reparse_point(path: &std::path::Path) -> bool {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    use std::os::windows::fs::MetadataExt;
    std::fs::symlink_metadata(path).is_ok_and(|m| {
        let attrs = m.file_attributes();
        attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 && attrs & FILE_ATTRIBUTE_DIRECTORY != 0
    })
}

#[cfg(not(target_os = "windows"))]
fn is_directory_reparse_point(_path: &std::path::Path) -> bool {
    false
}

/// The `git status`-parity dirty path set: every non-ignored
/// modified/untracked path, honouring
/// `submodule.<path>.ignore = {dirty,all,untracked}` from `.git/config`.
///
/// libgit2's `repo.statuses()` does not honour that config and always reports
/// the gitlink's WT state as `WT_MODIFIED` when the submodule's WT differs
/// from its HEAD, so without filtering a mesh with dirty submodules would get
/// its fast-forward pull falsely skipped. This is the path universe
/// [`ff_pull_blockers`] intersects the incoming `HEAD..upstream` diff against.
///
/// **Scope of parity.** Matches `git status --ignore-submodules=dirty` *for
/// submodule working-tree changes*. It does NOT distinguish staged gitlink
/// advances (`+`-prefix lines in `git status`, surfacing as `INDEX_MODIFIED`
/// on the parent's gitlink) from WT-dirt: the parent's view via
/// `repo.statuses()` reports both as `WT_MODIFIED` on the gitlink path. That
/// divergence is benign for the ff-pull gate (a `git pull --ff-only` on a
/// tree whose only dirt is staged changes either applies cleanly or aborts
/// without data loss) but the parity claim should NOT be relied on by any
/// future destructive-operation caller.
///
/// **Do not use this for data-safety decisions** (worktree close, base
/// restore, prune-badging): hiding submodule dirt in those callers risks
/// silently dropping user work. Its only consumer is [`ff_pull_blockers`] —
/// the `do_sync` Step 5 pre-pull gate shared by the spawn auto-sync and the
/// manual `git_sync` Tauri command — because the user's contract there is
/// "would this fast-forward overwrite my work?", not "is anything dirty?".
///
/// **`ignore = all`:** hides everything for the submodule, including HEAD
/// advance. **`ignore = untracked`:** only hides untracked files inside the
/// submodule, which libgit2 doesn't surface via the parent gitlink entry,
/// so this helper has nothing to filter for that rule.
///
/// **Config read:** `Repository::submodule().ignore_rule()` reads from
/// `.gitmodules`, NOT from `.git/config` — but the `ignore` setting lives in
/// `.git/config`, so this reads `cfg.entries("submodule\\..*\\.ignore")`
/// directly. Failure modes (no config, unreadable file) silently yield an
/// empty map, so we err on the side of reporting dirty.
///
/// **Return shape:** `Ok(Some(set))` is the dirty/untracked path set
/// (`Some(empty)` = clean); `Ok(None)` means a status entry carried no path
/// (libgit2's `StatusEntry::path` is optional). No caller can reason about an
/// unnameable entry, so `None` is the fail-closed signal — [`ff_pull_blockers`]
/// turns it into an `Err` (skip the pull).
fn dirty_paths_mirrors_git_status(
    repo: &Repository,
) -> Result<Option<BTreeSet<String>>, git2::Error> {
    let mut opts = status_options();
    let statuses = repo.statuses(Some(&mut opts))?;
    let ignore_rules = read_submodule_ignore_rules(repo);
    let mut paths = BTreeSet::new();
    for e in statuses.iter() {
        if is_ignored_entry(repo, &e) {
            continue;
        }
        let path = match e.path() {
            Ok(p) => p,
            Err(_) => return Ok(None),
        };
        if let Some(rule) = ignore_rules.get(path) {
            match rule.as_str() {
                "dirty" | "all" => continue,
                _ => {}
            }
        }
        paths.insert(path.to_string());
    }
    Ok(Some(paths))
}

/// The paths at which a fast-forward pull would overwrite local working-tree
/// changes — the exact set `git` names in "Your local changes to the following
/// files would be overwritten by merge" (tracked edits) or "untracked working
/// tree files would be overwritten" (untracked collisions).
///
/// This is the *precise* replacement for the old blanket "is the tree dirty?"
/// pull gate. `git pull --ff-only` does **not** refuse on a dirty tree in
/// general — it refuses only when a path it is about to rewrite also has a
/// local change. Local edits and untracked files in files the incoming commits
/// never touch are preserved by the fast-forward, so they must not block it.
/// Computing the intersection here lets `do_sync` skip the pull (and its
/// redundant network re-fetch) exactly when git would refuse, and run it
/// otherwise.
///
/// The intersection is between:
/// - the locally dirty/untracked paths (submodule-ignore-aware, via
///   [`dirty_paths_mirrors_git_status`]), and
/// - every path the `HEAD..upstream` diff touches. Both sides of each delta are
///   included so a local edit at the *source* of an upstream rename/delete, and
///   an untracked file at the *destination*, are both caught.
///
/// `Ok(vec![])` means the fast-forward is safe despite a dirty tree. `Err` means
/// "could not determine" (unreadable status, detached HEAD, no upstream) — the
/// caller must fail closed and skip the pull, because we cannot prove it safe.
pub(crate) fn ff_pull_blockers(repo: &Repository) -> Result<Vec<String>, String> {
    let dirty = match dirty_paths_mirrors_git_status(repo).map_err(|e| e.to_string())? {
        Some(paths) => paths,
        None => return Err("working-tree status had an unnameable entry".to_string()),
    };
    if dirty.is_empty() {
        return Ok(Vec::new());
    }

    let head = repo
        .head()
        .map_err(|e| format!("Failed to read HEAD: {}", e))?
        .peel_to_commit()
        .map_err(|e| format!("HEAD is not a commit: {}", e))?;
    let branch = head_branch_name(repo).ok_or_else(|| "HEAD is not on a branch".to_string())?;
    let upstream_oid = upstream_oid_for_branch(repo, &branch)
        .ok_or_else(|| format!("no upstream configured for refs/heads/{}", branch))?;
    let upstream = repo
        .find_commit(upstream_oid)
        .map_err(|e| format!("upstream is not a commit: {}", e))?;

    let head_tree = head.tree().map_err(|e| e.to_string())?;
    let upstream_tree = upstream.tree().map_err(|e| e.to_string())?;
    let diff = repo
        .diff_tree_to_tree(Some(&head_tree), Some(&upstream_tree), None)
        .map_err(|e| e.to_string())?;

    let mut incoming: BTreeSet<String> = BTreeSet::new();
    for delta in diff.deltas() {
        if let Some(p) = delta.old_file().path() {
            incoming.insert(p.to_string_lossy().into_owned());
        }
        if let Some(p) = delta.new_file().path() {
            incoming.insert(p.to_string_lossy().into_owned());
        }
    }

    Ok(dirty.intersection(&incoming).cloned().collect())
}

/// Read `submodule.<path>.ignore = {dirty,all,untracked,none}` entries from
/// `.git/config` and return a path→rule map. The lookup is intentionally
/// permissive — `Repository::submodule().ignore_rule()` reads from
/// `.gitmodules` (and returns the *default* `None` when nothing is set
/// there), but the `ignore` setting is recorded in `.git/config` by
/// `git submodule update --init`. Failure modes (missing config, unreadable
/// file) silently yield an empty map; the callers gate fetches so "no rule
/// found" ⇒ "report dirty" is the safe default.
fn read_submodule_ignore_rules(repo: &Repository) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let cfg = match repo.config() {
        Ok(c) => c,
        Err(_) => return map,
    };
    let mut entries = match cfg.entries(Some("submodule\\..*\\.ignore")) {
        Ok(e) => e,
        Err(_) => return map,
    };
    while let Some(entry) = entries.next() {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = match entry.name() {
            Ok(n) => n,
            Err(_) => continue,
        };
        let value = match entry.value() {
            Ok(v) => v.to_string(),
            Err(_) => continue,
        };
        // Key is e.g. "submodule.lib/foo.ignore"; strip prefix + suffix to
        // recover the gitlink path. The pattern above guarantees both halves
        // exist. Trim any trailing `/` so submodule paths that end with one
        // (rare, but possible in path-as-stored cases) match the
        // `repo.statuses()` path output, which never has a trailing slash.
        if let Some(stripped) = name
            .strip_prefix("submodule.")
            .and_then(|s| s.strip_suffix(".ignore"))
        {
            map.insert(stripped.trim_end_matches('/').to_string(), value);
        }
    }
    map
}

/// The abbreviated OID (respects the repo's `core.abbreviate`, default 7), as
/// `git rev-parse --short` would print it. Returns an empty string if the OID
/// can't be resolved (e.g. unborn HEAD passed a sentinel) rather than failing —
/// callers use it for display.
pub(crate) fn short_sha(repo: &Repository, oid: Oid) -> String {
    repo.find_object(oid, None)
        .ok()
        .and_then(|obj| obj.short_id().ok())
        .map(|buf| String::from_utf8_lossy(&buf).into_owned())
        .unwrap_or_default()
}

/// The branch a repo's HEAD points at, read from HEAD's symbolic target so it
/// survives the branch ref being deleted. Returns `None` for a detached HEAD
/// (no symbolic target).
pub(crate) fn head_branch_name(repo: &Repository) -> Option<String> {
    let head = repo.find_reference("HEAD").ok()?;
    let target = head.symbolic_target().ok()??;
    target.strip_prefix("refs/heads/").map(|s| s.to_string())
}

/// The upstream remote-tracking OID configured for a local branch, if there is
/// one and it resolves. `None` covers "no upstream configured" and "upstream
/// ref missing/unreadable" alike — callers that must distinguish those treat
/// `None` as "nothing to compare against".
///
/// Resolution is two-tier. `branch_upstream_name` maps `refs/heads/<b>`
/// through the remote's configured fetch refspec — but a remote wired
/// URL-only (a hand-written `remote.<r>.url` with no `remote.<r>.fetch`
/// line; seen in the wild 2026-07-17 on pixelcache) has no refspec to map
/// through, so git2 errors even though `branch.<b>.remote`/`.merge` are set
/// and `git pull` resolves the upstream fine. The fallback mirrors git's own
/// config lookup directly: `refs/remotes/<branch.<b>.remote>/<branch.<b>.merge
/// minus refs/heads/>`. Without it, every behind-count in the app reads 0 for
/// such a repo — the sidebar ↓N badge never shows and the sync machinery
/// reports "Already up to date" against a frozen ref.
pub(crate) fn upstream_oid_for_branch(repo: &Repository, branch: &str) -> Option<Oid> {
    let refname = format!("refs/heads/{}", branch);
    if let Ok(buf) = repo.branch_upstream_name(&refname) {
        if let Ok(name) = buf.as_str() {
            if let Some(oid) = repo.find_reference(name).ok().and_then(|r| r.target()) {
                return Some(oid);
            }
        }
    }
    // `branch_upstream_name` maps through the remote's configured fetch
    // refspec, so a URL-only remote (no `remote.<r>.fetch` — 2026-07-17
    // pixelcache incident) makes it error even though `branch.<b>.remote` is
    // set. Mirror `git pull`'s lookup from the branch config directly.
    let cfg = repo.config().ok()?;
    let remote = cfg.get_string(&format!("branch.{}.remote", branch)).ok()?;
    let merge = cfg.get_string(&format!("branch.{}.merge", branch)).ok()?;
    let merge_branch = merge.strip_prefix("refs/heads/")?;
    repo.find_reference(&format!("refs/remotes/{}/{}", remote, merge_branch))
        .ok()?
        .target()
}

/// `(ahead, behind)` of `local` relative to `upstream`, saturating to `u32`.
///
/// Uses git2's `graph_ahead_behind` rather than `git rev-list ...@{u}`: the
/// `@{u}` brace syntax is silently mangled by `Command::args` on Windows.
pub(crate) fn ahead_behind(
    repo: &Repository,
    local: Oid,
    upstream: Oid,
) -> Result<(u32, u32), git2::Error> {
    let (ahead, behind) = repo.graph_ahead_behind(local, upstream)?;
    Ok((
        ahead.try_into().unwrap_or(u32::MAX),
        behind.try_into().unwrap_or(u32::MAX),
    ))
}

/// The default branch of the remote named "origin".
///
/// Read from the local symbolic ref `refs/remotes/origin/HEAD`, so it costs
/// no network round-trip. Falls back to `"main"` when the remote is not
/// configured or the ref is missing.
pub(crate) fn default_branch(repo: &Repository) -> String {
    if let Ok(reference) = repo.find_reference("refs/remotes/origin/HEAD") {
        if let Ok(Some(target)) = reference.symbolic_target() {
            if let Some(branch) = target.strip_prefix("refs/remotes/origin/") {
                return branch.to_string();
            }
        }
    }
    "main".to_string()
}

/// The default branch of the repository at `path`, or `"main"` when the path
/// is not a repository.
pub(crate) fn default_branch_at(path: &str) -> String {
    match open_at(path) {
        Ok(repo) => default_branch(&repo),
        Err(_) => "main".to_string(),
    }
}

/// Whether `path` is a Git repository, and its default branch.
///
/// One open for both facts — the sidebar's static snapshot asks for them
/// together, and opening twice was the pre-#431 double-open this replaced.
pub(crate) fn repo_static_at(path: &str) -> (bool, String) {
    match open_at(path) {
        Ok(repo) => (true, default_branch(&repo)),
        Err(_) => (false, "main".to_string()),
    }
}

/// Normalise a path for equality comparison: convert to host form, trim a
/// trailing separator, and canonicalise (best-effort — on Windows a held-handle
/// error falls back to a slash-normalised string compare). Used to match
/// worktree paths against the live agent-node path list.
pub fn normalize_for_compare(path: &str) -> String {
    let host = to_host_path(path);
    let trimmed = host.trim_end_matches(['/', '\\']);
    std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| trimmed.replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::test_helpers::{commit_file, init_repo_with_commit, TestDir};
    use std::fs;

    /// The #2193 regression, in the shape a worktree actually takes: a
    /// directory junction under a **directory-only** ignore rule
    /// (`src-tauri/.gitignore`'s anchored `/target/`).
    ///
    /// The `CLAUDE.md` worktree setup points an agent at a `node_modules`
    /// junction in a fresh worktree; junctioning `src-tauri/target` at the main
    /// checkout's cargo cache is the natural extension and saves a ~5 minute
    /// rebuild. libgit2 reported that junction as an untracked *file*, so the
    /// directory-only rule never matched and every wrap-up verification called
    /// a clean worktree dirty while `git status` reported it clean.
    ///
    /// Paired with [`is_dirty_true_for_junction_with_no_ignore_rule`] and the
    /// modified-tracked-file half of this test: an ignored junction must not
    /// register, but real work still must.
    #[cfg(target_os = "windows")]
    mod junction_tests {
        use super::*;
        use crate::env::test_helpers::{init_repo_with_commit, junction_dir, TestDir};
        use std::fs;

        /// A repo whose `src-tauri/.gitignore` ignores only `/target/`, plus a
        /// payload directory to stand in for a shared cargo cache. Returns the
        /// open repository, the test dir, and the payload path.
        fn repo_with_ignored_target() -> (git2::Repository, TestDir, std::path::PathBuf) {
            let td = TestDir::new("prim_junction");
            let repo = init_repo_with_commit(
                td.path(),
                &[("f.txt", "a\n"), ("src-tauri/.gitignore", "/target/\n")],
            );
            let payload = td.sibling("payload");
            fs::create_dir_all(payload.join("debug")).unwrap();
            fs::write(payload.join("debug").join("build.bin"), b"x").unwrap();
            (repo, td, payload)
        }

        #[test]
        fn is_dirty_false_for_junction_under_directory_only_ignore_rule() {
            let (repo, td, payload) = repo_with_ignored_target();
            let target = td.path().join("src-tauri").join("target");
            junction_dir(&target, &payload);

            // The junction resolves, or the assertion below would be vacuous:
            // a missing path would leave the tree clean for the wrong reason.
            assert_eq!(
                fs::read_dir(target.join("debug")).unwrap().count(),
                1,
                "the junction must resolve to the payload for this fixture to mean anything"
            );
            assert!(
                !is_dirty(&repo).unwrap(),
                "a junction under a \
             directory-only ignore rule must be ignored, matching \
             `git status --porcelain` (#2193)"
            );

            // ... and the gate must still see real work in the same tree.
            fs::write(td.path().join("f.txt"), "changed\n").unwrap();
            assert!(
                is_dirty(&repo).unwrap(),
                "a modified tracked file must still be dirty"
            );
        }

        /// The control for the test above: the fix re-checks the ignore rules,
        /// it does not hide junctions wholesale. This junction is covered by no
        /// ignore rule, so both `git status` and the gate must report it.
        #[test]
        fn is_dirty_true_for_junction_with_no_ignore_rule() {
            let (repo, td, payload) = repo_with_ignored_target();
            junction_dir(&td.path().join("shared-cache"), &payload);
            assert!(
                is_dirty(&repo).unwrap(),
                "an unignored junction is real untracked work and must stay dirty"
            );
        }
    }

    #[test]
    fn is_dirty_false_on_clean_repo() {
        let td = TestDir::new("prim_clean");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        assert!(!is_dirty(&repo).unwrap());
    }

    #[test]
    fn is_dirty_true_with_untracked_file() {
        let td = TestDir::new("prim_untracked");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        fs::write(td.path().join("scratch.txt"), "x").unwrap();
        assert!(is_dirty(&repo).unwrap());
    }

    #[test]
    fn is_dirty_true_with_modified_tracked_file() {
        let td = TestDir::new("prim_modified");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        fs::write(td.path().join("f.txt"), "changed\n").unwrap();
        assert!(is_dirty(&repo).unwrap());
    }

    /// Build a parent repo at `td` with one tracked file, then register
    /// a real submodule at `<root>/sub` whose working tree is dirty after
    /// the parent commit. The parent's `.git/config` carries
    /// `submodule.sub.ignore = <rule>`; the test sets `rule` per-case.
    ///
    /// Returns the open `Repository` for the parent so callers can assert
    /// against `is_dirty`. Mirrors the regression seen on 2026-07-04 against
    /// lambo-recomp's `lib/N64ModernRuntime` + `lib/rt64` — submodules with
    /// uncommitted internal edits whose parent carries `submodule.X.ignore =
    /// dirty` so `git status` itself reports clean.
    fn make_submodule_setup(td: &TestDir, ignore_rule: Option<&str>) -> git2::Repository {
        use std::path::Path;
        // 1. Submodule as its own repo (one commit, one file).
        let sub_root = td.path().join("sub");
        fs::create_dir_all(&sub_root).unwrap();
        let _sub = init_repo_with_commit(&sub_root, &[("sub.txt", "x\n")]);

        // 2. Parent repo.
        let parent = init_repo_with_commit(td.path(), &[("root.txt", "r\n")]);
        let url = format!("file://{}", sub_root.to_str().unwrap().replace('\\', "/"));

        // 3. Register + init + add gitlink to index.
        let mut sm = parent.submodule(&url, Path::new("sub"), true).unwrap();
        sm.init(true).unwrap();
        sm.add_to_index(true).unwrap();

        // 4. `.gitmodules` is written to disk by `submodule()` but NOT added
        //    to the index — `git submodule add` would do that for us. Stage
        //    it manually so the parent can commit the registration.
        parent
            .index()
            .unwrap()
            .add_path(Path::new(".gitmodules"))
            .unwrap();
        parent.index().unwrap().write().unwrap();

        // 5. Apply the per-test ignore rule. `None` means "leave the config
        // untouched" — each test uses a fresh `TestDir` so no rule exists to
        // begin with; we don't explicitly clear because the fixture starts
        // blank by construction.
        let mut cfg = parent.config().unwrap();
        if let Some(rule) = ignore_rule {
            cfg.set_str("submodule.sub.ignore", rule).unwrap();
        }

        // 6. Commit .gitmodules + gitlink.
        let sig = git2::Signature::now("test", "test@example.com").unwrap();
        let mut index = parent.index().unwrap();
        let tree_oid = index.write_tree().unwrap();
        let parent_commit = parent.head().unwrap().peel_to_commit().unwrap();
        let tree = parent.find_tree(tree_oid).unwrap();
        parent
            .commit(
                Some("HEAD"),
                &sig,
                &sig,
                "add submodule",
                &tree,
                &[&parent_commit],
            )
            .unwrap();

        // 7. Make the submodule's working tree dirty post-commit, matching
        //    the production scenario (submodule HEAD matches the parent's
        //    gitlink; submodule WT has uncommitted edits).
        fs::write(sub_root.join("sub.txt"), "y\n").unwrap();

        // Submodule + commit borrows of `parent` end here; drop them so we
        // can move `parent` out at return time.
        drop((sm, parent_commit, tree));
        parent
    }

    #[test]
    fn dirty_paths_mirrors_git_status_submodule_wt_dirty_with_ignore_dirty_says_clean() {
        // Mirrors lambo-recomp's 2026-07-04 regression:
        //   - submodule WT has uncommitted edits
        //   - submodule HEAD matches the parent's recorded gitlink SHA
        //   - parent's .git/config sets `submodule.sub.ignore = dirty`
        // `git status` honours the ignore rule and reports clean.
        // `dirty_paths_mirrors_git_status` must do the same or the sync's
        // ff-pull is falsely skipped with "fast-forward skipped: working
        // tree has uncommitted changes" (the user-visible message lives in
        // commands/git.rs's sync_outcome_to_git_sync_result; the gate that
        // emits SyncOutcome::FetchedButDirty is do_sync Step 5 via
        // ff_pull_blockers).
        // Note: `is_dirty` (strict) would still report this as dirty — that's
        // the correct behaviour for data-safety gates, just not for the pull.
        let td = TestDir::new("prim_submod_ignore_dirty");
        let parent = make_submodule_setup(&td, Some("dirty"));
        assert!(
            dirty_paths_mirrors_git_status(&parent)
                .unwrap()
                .unwrap()
                .is_empty(),
            "dirty_paths_mirrors_git_status must mirror `git status`, which honours \
             submodule.<path>.ignore = dirty"
        );
    }

    #[test]
    fn dirty_paths_mirrors_git_status_submodule_wt_dirty_without_ignore_dirty_says_dirty() {
        // No `submodule.sub.ignore` set: libgit2's WT_MODIFIED on the
        // gitlink is the canonical dirty signal and `git status` agrees.
        // Pairs with the case above to pin down the symmetry: ignore=dirty
        // filters, !ignore=dirty keeps.
        let td = TestDir::new("prim_submod_no_ignore");
        let parent = make_submodule_setup(&td, None);
        assert!(
            !dirty_paths_mirrors_git_status(&parent)
                .unwrap()
                .unwrap()
                .is_empty(),
            "without ignore=dirty, a dirty submodule WT must still report as dirty"
        );
    }

    #[test]
    fn dirty_paths_mirrors_git_status_submodule_wt_dirty_with_ignore_all_says_clean() {
        // `submodule.X.ignore = all` hides everything for the submodule,
        // including any HEAD-advance dirt. Mirrors what
        // `git status --ignore-submodules=all` does.
        let td = TestDir::new("prim_submod_ignore_all");
        let parent = make_submodule_setup(&td, Some("all"));
        assert!(
            dirty_paths_mirrors_git_status(&parent)
                .unwrap()
                .unwrap()
                .is_empty(),
            "ignore=all must filter WT-only submodule dirt"
        );
    }

    #[test]
    fn is_dirty_strict_submodule_wt_dirty_still_says_dirty_with_ignore_dirty() {
        // The strict canonical [`is_dirty`] is consumed by data-safety gates
        // (worktree close, base restore, prune badging). It must NOT hide
        // submodule dirt regardless of `submodule.X.ignore` — otherwise those
        // callers silently lose user work. This test pins that contract:
        // same fixture as the parity test, but asserting strict-is-dirty.
        let td = TestDir::new("prim_submod_strict_keeps");
        let parent = make_submodule_setup(&td, Some("dirty"));
        assert!(
            is_dirty(&parent).unwrap(),
            "strict is_dirty must NOT honour submodule.X.ignore — \
             data-safety gates depend on it staying strict"
        );
    }

    /// Build the "remote is ahead, local checkout can be dirtied" shape without
    /// a network round-trip: local branch at the base commit, its upstream
    /// (`origin/<branch>`) one commit ahead that changes `upstream_path`, and
    /// the branch wired to the `origin` remote the way `git remote add` +
    /// `push -u` would. The local branch is rewound to the base so the upstream
    /// commit is visible only through the tracking ref (exactly what
    /// `do_sync`'s behind-count and `ff_pull_blockers`' diff consume).
    fn repo_behind_upstream(
        td: &TestDir,
        base_files: &[(&str, &str)],
        upstream_path: &str,
        upstream_content: &str,
    ) -> git2::Repository {
        let repo = init_repo_with_commit(td.path(), base_files);
        let branch = head_branch_name(&repo).unwrap();
        let base = repo.head().unwrap().peel_to_commit().unwrap().id();

        // One commit ahead of base, on the upstream side only.
        let ahead = commit_file(&repo, td.path(), upstream_path, upstream_content);

        repo.remote("origin", td.path().to_str().unwrap()).unwrap();
        {
            let mut cfg = repo.config().unwrap();
            cfg.set_str(&format!("branch.{}.remote", branch), "origin")
                .unwrap();
            cfg.set_str(
                &format!("branch.{}.merge", branch),
                &format!("refs/heads/{}", branch),
            )
            .unwrap();
        }
        repo.reference(
            &format!("refs/remotes/origin/{}", branch),
            ahead,
            true,
            "test",
        )
        .unwrap();

        {
            let base_commit = repo.find_commit(base).unwrap();
            repo.reset(base_commit.as_object(), git2::ResetType::Hard, None)
                .unwrap();
        }
        repo
    }

    #[test]
    fn ff_pull_blockers_empty_on_clean_tree() {
        let td = TestDir::new("ff_blockers_clean");
        let repo = repo_behind_upstream(
            &td,
            &[("upstream.txt", "u0\n"), ("local.txt", "l0\n")],
            "upstream.txt",
            "u1\n",
        );
        assert_eq!(ff_pull_blockers(&repo).unwrap(), Vec::<String>::new());
    }

    #[test]
    fn ff_pull_blockers_empty_for_non_overlapping_edits_and_untracked_files() {
        // The 2026-09 aerogauge-recomp case: local edits + untracked files sit
        // in paths the incoming commit never touches. `git pull --ff-only`
        // fast-forwards and preserves them, so they must NOT be reported as
        // blockers.
        let td = TestDir::new("ff_blockers_nonoverlap");
        let repo = repo_behind_upstream(
            &td,
            &[("upstream.txt", "u0\n"), ("local.txt", "l0\n")],
            "upstream.txt",
            "u1\n",
        );
        fs::write(td.path().join("local.txt"), "local edit\n").unwrap();
        fs::write(td.path().join("scratch-untracked.txt"), "x\n").unwrap();
        assert_eq!(
            ff_pull_blockers(&repo).unwrap(),
            Vec::<String>::new(),
            "edits/untracked files in paths the ff does not rewrite must not block"
        );
    }

    #[test]
    fn ff_pull_blockers_lists_a_dirty_path_the_ff_would_overwrite() {
        // The genuine blocker: local edit to the very file the incoming commit
        // changes. `git pull --ff-only` aborts here, so we must report it.
        let td = TestDir::new("ff_blockers_overlap");
        let repo = repo_behind_upstream(
            &td,
            &[("upstream.txt", "u0\n"), ("local.txt", "l0\n")],
            "upstream.txt",
            "u1\n",
        );
        fs::write(td.path().join("upstream.txt"), "local edit\n").unwrap();
        assert_eq!(
            ff_pull_blockers(&repo).unwrap(),
            vec!["upstream.txt".to_string()]
        );
    }

    #[test]
    fn ff_pull_blockers_lists_untracked_collision_with_an_incoming_add() {
        // Untracked file at a path the ff adds: git refuses ("untracked working
        // tree files would be overwritten"), so it is a real blocker.
        let td = TestDir::new("ff_blockers_untracked_collision");
        let repo = repo_behind_upstream(&td, &[("local.txt", "l0\n")], "new.txt", "incoming\n");
        fs::write(td.path().join("new.txt"), "untracked local\n").unwrap();
        assert_eq!(
            ff_pull_blockers(&repo).unwrap(),
            vec!["new.txt".to_string()]
        );
    }

    #[test]
    fn short_sha_is_nonempty_prefix_of_full_oid() {
        let td = TestDir::new("prim_shortsha");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        let oid = repo.head().unwrap().peel_to_commit().unwrap().id();
        let short = short_sha(&repo, oid);
        assert!(!short.is_empty());
        assert!(oid.to_string().starts_with(&short));
        assert!(short.len() >= 7);
    }

    #[test]
    fn head_branch_name_returns_branch_then_none_when_detached() {
        let td = TestDir::new("prim_headbranch");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        // init_repo_with_commit commits on whatever the default branch is.
        let on_branch = head_branch_name(&repo);
        assert!(on_branch.is_some(), "expected a symbolic HEAD branch");

        let head = repo.head().unwrap().peel_to_commit().unwrap();
        repo.set_head_detached(head.id()).unwrap();
        assert_eq!(head_branch_name(&repo), None, "detached HEAD has no branch");
    }

    #[test]
    fn ahead_behind_counts_both_directions() {
        let td = TestDir::new("prim_aheadbehind");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        let base = repo.head().unwrap().peel_to_commit().unwrap().id();
        let next = commit_file(&repo, td.path(), "f.txt", "b\n");

        assert_eq!(ahead_behind(&repo, next, base).unwrap(), (1, 0));
        assert_eq!(ahead_behind(&repo, base, next).unwrap(), (0, 1));
        assert_eq!(ahead_behind(&repo, base, base).unwrap(), (0, 0));
    }

    #[test]
    fn upstream_oid_for_branch_resolves_configured_tracking_branch() {
        let td = TestDir::new("prim_upstream");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        let branch = head_branch_name(&repo).unwrap();
        let base = repo.head().unwrap().peel_to_commit().unwrap().id();

        // A configured remote (with its default fetch refspec) is what lets
        // `branch_upstream_name` map the branch's `merge` ref to the
        // `refs/remotes/origin/*` tracking ref.
        repo.remote("origin", td.path().to_str().unwrap()).unwrap();
        // Point a remote-tracking ref at the base commit and wire the branch's
        // upstream config to it, then advance the local branch by one commit.
        repo.reference(
            &format!("refs/remotes/origin/{}", branch),
            base,
            false,
            "test",
        )
        .unwrap();
        let mut cfg = repo.config().unwrap();
        cfg.set_str(&format!("branch.{}.remote", branch), "origin")
            .unwrap();
        cfg.set_str(
            &format!("branch.{}.merge", branch),
            &format!("refs/heads/{}", branch),
        )
        .unwrap();
        let local = commit_file(&repo, td.path(), "f.txt", "b\n");

        let upstream = upstream_oid_for_branch(&repo, &branch).expect("upstream resolves");
        assert_eq!(upstream, base);
        assert_eq!(ahead_behind(&repo, local, upstream).unwrap(), (1, 0));
    }

    #[test]
    fn upstream_oid_for_branch_falls_back_to_branch_config_when_refspec_missing() {
        // 2026-07-17 pixelcache incident: `.git/config` has
        // `remote.origin.url` + `branch.<b>.remote`/`.merge`, but NO
        // `remote.origin.fetch` refspec (remote wired by hand, not via
        // `git remote add`). git2's `branch_upstream_name` maps the branch
        // through the fetch refspec, so it errors — yet git itself (and
        // `git pull`) resolves the upstream fine from the branch config.
        // The fallback must do the same, or every behind-count in the app
        // silently reads 0 against a frozen tracking ref.
        let td = TestDir::new("prim_upstream_no_refspec");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        let branch = head_branch_name(&repo).unwrap();
        let base = repo.head().unwrap().peel_to_commit().unwrap().id();

        // URL-only remote: write the config key directly — `repo.remote()`
        // would also write the fetch refspec, defeating the test.
        let mut cfg = repo.config().unwrap();
        cfg.set_str("remote.origin.url", td.path().to_str().unwrap())
            .unwrap();
        cfg.set_str(&format!("branch.{}.remote", branch), "origin")
            .unwrap();
        cfg.set_str(
            &format!("branch.{}.merge", branch),
            &format!("refs/heads/{}", branch),
        )
        .unwrap();
        repo.reference(
            &format!("refs/remotes/origin/{}", branch),
            base,
            false,
            "test",
        )
        .unwrap();

        assert_eq!(
            upstream_oid_for_branch(&repo, &branch),
            Some(base),
            "upstream must resolve via branch.<b>.remote/.merge when the \
             remote has no fetch refspec"
        );
    }

    #[test]
    fn upstream_oid_for_branch_none_without_tracking_config() {
        let td = TestDir::new("prim_no_upstream");
        let repo = init_repo_with_commit(td.path(), &[("f.txt", "a\n")]);
        let branch = head_branch_name(&repo).unwrap();
        assert_eq!(upstream_oid_for_branch(&repo, &branch), None);
    }

    #[test]
    fn normalize_for_compare_is_stable_across_trailing_slash() {
        let td = TestDir::new("prim_normalize");
        let p = td.path().to_string_lossy().to_string();
        let with_slash = format!("{}/", p.trim_end_matches(['/', '\\']));
        assert_eq!(
            normalize_for_compare(&p),
            normalize_for_compare(&with_slash)
        );
    }
}
