//! Read-only close safety: dirty state and commits retained by other refs.

use super::*;

/// Inspect a worktree to decide whether closing its node can remove it.
///
/// A worktree we can't even open as a repository — its directory is gone or its
/// git metadata is unreadable — has no detectable work to protect and nothing
/// removable, so it reports `worktree_path: None` ("nothing to remove, safe to
/// close") rather than failing. Blocking the close on it would leave the node
/// permanently un-closable from the UI (#239).
pub fn close_safety(path: &str) -> WorktreeCloseSafety {
    let host_path = to_host_path(path);
    let nothing_to_remove = WorktreeCloseSafety {
        worktree_path: None,
        has_uncommitted: false,
        has_unpushed: false,
        is_detached: false,
    };

    let Ok(repo) = Repository::open(&host_path) else {
        return nothing_to_remove;
    };
    let Ok(head) = repo.head() else {
        return nothing_to_remove;
    };

    // Fail closed: an unreadable status means we can't prove the worktree is
    // safe to remove, so treat it as having work to protect.
    let has_uncommitted = primitives::is_dirty(&repo).unwrap_or(true);
    let is_detached = !head.is_branch();
    let has_unpushed = head
        .target()
        .map(|head_oid| {
            head_has_unpushed_or_unmerged_commits(&repo, &head, head_oid, is_detached, &[])
        })
        .unwrap_or(false);

    WorktreeCloseSafety {
        worktree_path: Some(path.to_string()),
        has_uncommitted,
        has_unpushed,
        is_detached,
    }
}

pub fn clone_safety(path: &str) -> WorktreeCloseSafety {
    let host_path = to_host_path(path);
    let (has_uncommitted, has_unpushed, is_detached) =
        match std::path::Path::new(&host_path).try_exists() {
            Ok(false) => (false, false, false),
            _ => inspect_clone(&host_path).unwrap_or((true, true, false)),
        };
    WorktreeCloseSafety {
        worktree_path: Some(path.to_string()),
        has_uncommitted,
        has_unpushed,
        is_detached,
    }
}

fn inspect_clone(host_path: &str) -> Result<(bool, bool, bool), git2::Error> {
    let main = Repository::open(host_path)?;
    let (has_uncommitted, has_unpushed) = work_at_risk(&main)?;
    Ok((has_uncommitted, has_unpushed, main.head_detached()?))
}

fn work_at_risk(main: &Repository) -> Result<(bool, bool), git2::Error> {
    let mut has_unpushed = match main.find_reference("refs/stash") {
        Ok(_) => true,
        Err(error) if error.code() == git2::ErrorCode::NotFound => false,
        Err(error) => return Err(error),
    };

    let mut tips = Vec::new();
    for branch in main.branches(Some(git2::BranchType::Local))? {
        tips.push(branch?.0.get().peel_to_commit()?.id());
    }

    let mut linked = Vec::new();
    for name in main.worktrees()?.iter() {
        linked.push(Repository::open_from_worktree(&main.find_worktree(name?)?)?);
    }

    let mut has_uncommitted = false;
    for checkout in std::iter::once(main).chain(&linked) {
        has_uncommitted |= primitives::is_dirty(checkout)?;
        if let Some((_, oid)) = head_with_commit(checkout)? {
            tips.push(oid);
        }
        for submodule in checkout.submodules()? {
            if !submodule_has_repository(checkout, &submodule)? {
                continue;
            }
            let (uncommitted, unpushed) = work_at_risk(&submodule.open()?)?;
            has_uncommitted |= uncommitted;
            has_unpushed |= unpushed;
        }
    }

    if !has_unpushed && !tips.is_empty() {
        let mut walk = main.revwalk()?;
        for tip in tips {
            walk.push(tip)?;
        }
        walk.hide_glob("refs/remotes/*")?;
        has_unpushed = walk.next().transpose()?.is_some();
    }
    Ok((has_uncommitted, has_unpushed))
}

fn submodule_has_repository(
    checkout: &Repository,
    submodule: &git2::Submodule,
) -> Result<bool, git2::Error> {
    let exists = |path: std::path::PathBuf| {
        path.try_exists()
            .map_err(|error| git2::Error::from_str(&error.to_string()))
    };
    let git_dir = checkout
        .path()
        .join("modules")
        .join(submodule.name().unwrap_or_default());
    let in_checkout = checkout
        .workdir()
        .map(|workdir| workdir.join(submodule.path()).join(".git"));
    Ok(exists(git_dir)? || in_checkout.map_or(Ok(false), exists)?)
}

pub fn delete_check(path: &str, deleted_branches: &[String]) -> WorktreeDeleteCheck {
    let host_path = to_host_path(path);
    match std::path::Path::new(&host_path).try_exists() {
        Ok(true) => {}
        Ok(false) => return WorktreeDeleteCheck::Missing,
        Err(_) => return WorktreeDeleteCheck::Unreadable,
    }
    inspect_existing(&host_path, deleted_branches).unwrap_or(WorktreeDeleteCheck::Unreadable)
}

fn inspect_existing(
    host_path: &str,
    deleted_branches: &[String],
) -> Result<WorktreeDeleteCheck, git2::Error> {
    let repo = Repository::open(host_path)?;
    let Some((head, head_oid)) = head_with_commit(&repo)? else {
        return Ok(WorktreeDeleteCheck::BranchMissing);
    };
    let is_detached = !head.is_branch();
    Ok(WorktreeDeleteCheck::Inspected {
        has_uncommitted: primitives::is_dirty(&repo)?,
        has_unpushed: head_has_unpushed_or_unmerged_commits(
            &repo,
            &head,
            head_oid,
            is_detached,
            deleted_branches,
        ),
        is_detached,
    })
}

pub fn has_uncommitted_changes(path: &str) -> bool {
    inspect_changes(&to_host_path(path)).unwrap_or(false)
}

fn inspect_changes(host_path: &str) -> Result<bool, git2::Error> {
    let repo = Repository::open(host_path)?;
    if head_with_commit(&repo)?.is_none() {
        return Ok(false);
    }
    primitives::is_dirty(&repo)
}

fn head_with_commit(repo: &Repository) -> Result<Option<(Reference<'_>, Oid)>, git2::Error> {
    let head = match repo.head() {
        Ok(head) => head,
        Err(error) if error.code() == git2::ErrorCode::UnbornBranch => return Ok(None),
        Err(error) => return Err(error),
    };
    let head_oid = head.peel_to_commit()?.id();
    Ok(Some((head, head_oid)))
}

pub(super) fn head_has_unpushed_or_unmerged_commits(
    repo: &Repository,
    head: &Reference,
    head_oid: Oid,
    is_detached: bool,
    deleted_branches: &[String],
) -> bool {
    let current_refname = head.name().ok();

    if !is_detached {
        if let Some(refname) = current_refname {
            if let Ok(upstream_buf) = repo.branch_upstream_name(refname) {
                // Each step short-circuits on success only. A missing or
                // unreadable tracking ref is the everyday post-merge state
                // (`git status` shows `[gone]` after a squash-merge + remote
                // auto-delete); the reachability walk below is the better
                // safety net there, so we fall through instead of warning
                // unconditionally (#252).
                if let Ok(upstream_refname) = upstream_buf.as_str() {
                    if let Ok(upstream_ref) = repo.find_reference(upstream_refname) {
                        if let Some(upstream_oid) = upstream_ref.target() {
                            return primitives::ahead_behind(repo, head_oid, upstream_oid)
                                .map(|(ahead, _)| ahead > 0)
                                .unwrap_or(true);
                        }
                    }
                }
            }
        }
    }

    !head_is_reachable_from_another_branch_or_remote(
        repo,
        head_oid,
        current_refname,
        deleted_branches,
    )
}

pub(super) fn head_is_reachable_from_another_branch_or_remote(
    repo: &Repository,
    head_oid: Oid,
    current_refname: Option<&str>,
    deleted_branches: &[String],
) -> bool {
    let Ok(references) = repo.references() else {
        return false;
    };

    for reference in references.flatten() {
        let Ok(name) = reference.name() else {
            continue;
        };
        if Some(name) == current_refname || name.ends_with("/HEAD") {
            continue;
        }
        if name
            .strip_prefix("refs/heads/")
            .is_some_and(|branch| deleted_branches.iter().any(|deleted| deleted == branch))
        {
            continue;
        }
        if !name.starts_with("refs/heads/") && !name.starts_with("refs/remotes/") {
            continue;
        }
        let Some(ref_oid) = reference.target() else {
            continue;
        };

        if ref_oid == head_oid || repo.graph_descendant_of(ref_oid, head_oid).unwrap_or(false) {
            return true;
        }
    }

    false
}
