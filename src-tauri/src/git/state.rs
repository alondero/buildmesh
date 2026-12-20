//! The capability-shaped read of a repository's state (issue #2526).
//!
//! Before this module, every command that needed to know something about a
//! repository opened a `git2::Repository` itself and re-derived the same
//! primitives — "is the repo dirty", "what changed and by how many lines",
//! "which branch, how far ahead". The raw handle was the interface, so the
//! primitives leaked out of `git/` and the copies drifted apart.
//!
//! Now a caller says **what it wants** and gets plain data back:
//!
//! - [`Baseline`] says *which* baseline a read is relative to — the working
//!   tree, or a base ref resolved through the merge-base rule of ADR 0005.
//!
//! Every changed-file view in Buildmesh derives its line counts from
//! [`crate::git::status_stats::delta_counts`], so the Changed Files Section
//! and the Node Change Set can no longer disagree about a file's line counts.

use git2::{Repository, Status, StatusOptions};
use std::collections::{HashMap, HashSet};

use super::diff;
use super::primitives;
use super::status_stats;
use super::topology::TopologyCache;

/// Which baseline a read is relative to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Baseline {
    /// HEAD-relative: the uncommitted changes only — the index plus the
    /// working tree.
    WorkingTree,
    /// The merge-base with `base_ref`, then the working tree. This is what
    /// "everything the agent changed since branching" means (ADR 0005).
    BaseRef(String),
}

/// Why a state read failed.
#[derive(Debug)]
pub enum GitQueryError {
    /// The repository at the requested path could not be opened.
    Open(git2::Error),
    /// A read inside the repository failed.
    Read(git2::Error),
    /// The repository has no working directory — a bare repository.
    NoWorkingDirectory,
}

impl std::fmt::Display for GitQueryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GitQueryError::Open(error) | GitQueryError::Read(error) => write!(f, "{error}"),
            GitQueryError::NoWorkingDirectory => {
                write!(f, "Git repository has no working directory")
            }
        }
    }
}

impl std::error::Error for GitQueryError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            GitQueryError::Open(error) | GitQueryError::Read(error) => Some(error),
            GitQueryError::NoWorkingDirectory => None,
        }
    }
}

impl From<git2::Error> for GitQueryError {
    /// A libgit2 failure inside an already-open repository is a read
    /// failure. An *open* failure is mapped explicitly by the caller, which
    /// knows the path the user gave.
    fn from(error: git2::Error) -> Self {
        GitQueryError::Read(error)
    }
}

/// Where HEAD points.
///
/// The cheap facts only — reading this never walks the commit graph, so it
/// is safe on a hot path. [`BranchStatus`] adds the distance to the upstream.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct HeadInfo {
    /// The branch name, or `HEAD` when the repository is detached. `None`
    /// when HEAD is unborn or its ref name is not representable as UTF-8 —
    /// both cases where there is no branch to report.
    pub branch: Option<String>,
    /// The short SHA of HEAD's commit. Empty when there is no commit.
    pub short_sha: String,
}

/// How far the current branch is from its upstream.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BranchStatus {
    /// The branch name, or `HEAD` when the repository is detached.
    pub name: String,
    /// Commits on the current branch that the upstream does not have.
    pub ahead: u32,
    /// Commits on the upstream that the current branch does not have.
    pub behind: u32,
    /// The short SHA of HEAD's commit.
    pub short_sha: String,
}

/// One file's working-tree status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileStatus {
    /// The repository-relative path.
    pub path: String,
    /// `added`, `modified`, `deleted`, `renamed` or `untracked`.
    pub status: String,
    /// The change is in the index.
    pub staged: bool,
    /// The change is in the working tree.
    pub unstaged: bool,
    /// Lines added, relative to the baseline.
    pub additions: usize,
    /// Lines deleted, relative to the baseline.
    pub deletions: usize,
}

/// One file changed relative to a baseline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangedFile {
    /// The repository-relative path.
    pub path: String,
    /// The previous path, for a rename.
    pub old_path: Option<String>,
    /// `added`, `deleted`, `renamed`, `untracked` or `modified`.
    pub status: String,
    /// Lines added.
    pub additions: usize,
    /// Lines deleted.
    pub deletions: usize,
}

/// How many files changed, by kind.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StatusSummary {
    pub total: usize,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchCommit {
    pub short_sha: String,
    pub summary: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BranchCommitList {
    pub commits: Vec<BranchCommit>,
    pub truncated: bool,
}

pub const MAX_CHANGED_FILES: usize = 1_000;
pub const MAX_RUN_COMMITS: usize = 100;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StatusList {
    pub files: Vec<FileStatus>,
    pub total: usize,
    pub summary: StatusSummary,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChangedFileList {
    pub files: Vec<ChangedFile>,
    pub total: usize,
    pub summary: StatusSummary,
}

/// The wrap-up verification's view of a repository.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WrapupGitState {
    /// The working tree has uncommitted changes.
    pub dirty: bool,
    /// The branch HEAD points at.
    pub branch: Option<String>,
    /// The branch is fully pushed to its upstream.
    pub pushed: bool,
    /// The reason the repository could not be opened, when it could not be.
    pub repo_error: Option<String>,
}

fn is_managed_harness_runtime_file(path: &str) -> bool {
    matches!(
        path,
        ".agents/hooks.json"
            | ".agents/settings.local.json"
            | ".claude/settings.local.json"
            | ".cursor/hooks.json"
            | ".codex/hooks.json"
            | ".codex/config.toml"
            | ".devin/hooks.v1.json"
    ) || path.starts_with(".opencode/buildmesh2/")
        || path.starts_with(".opencode/buildmesh-attention2/")
}

pub(crate) fn clean_checkout_head(host_path: &str) -> Result<String, String> {
    let repo = Repository::open(host_path)
        .map_err(|error| format!("cannot open the assigned reviewer worktree: {error}"))?;
    if repo.workdir().is_none() {
        return Err("the assigned reviewer repository has no worktree".into());
    }
    let head = || {
        super::sha::resolve_sha(&repo, &super::sha::ShaSource::LocalHead)
            .map_err(|error| error.to_string())
    };
    let before = head()?;
    let mut options = StatusOptions::new();
    options.include_untracked(true).recurse_untracked_dirs(true);
    let dirty = repo
        .statuses(Some(&mut options))
        .map_err(|error| format!("cannot check reviewer worktree status: {error}"))?
        .iter()
        .any(|entry| {
            if primitives::is_ignored_entry(&repo, &entry) {
                return false;
            }
            let managed = entry.status().is_wt_new()
                && entry.path().is_ok_and(is_managed_harness_runtime_file);
            !managed
        });
    if dirty {
        return Err("the assigned reviewer worktree has uncommitted changes".into());
    }
    if head()? != before {
        return Err("the assigned reviewer worktree changed HEAD during verification".into());
    }
    Ok(before.to_string())
}

/// The wrap-up verification's view of the repository at `host_path`.
///
/// The open is self-healing: an MSYS-flavoured git leaves Git-Bash-style
/// `/f/...` paths in the worktree link files that the agent's CLI reads
/// fine but libgit2 reports as NotFound (the 2026-07-17 gh252 incident —
/// the agent had to run `git worktree repair` itself). Sanitizing both link
/// sides and retrying once means a format-only mismatch never reaches the
/// caller as a failure.
pub fn wrapup_state_at(host_path: &str, env_type: crate::models::EnvType) -> WrapupGitState {
    let opened = Repository::open(host_path).or_else(|first_err| {
        tracing::info!(
            "open failed ({}); sanitizing worktree links and retrying",
            first_err
        );
        if let Err(error) = super::worktree::sanitize_git_worktree(host_path, env_type) {
            tracing::warn!("sanitize failed: {}", error);
        }
        Repository::open(host_path)
    });

    match opened {
        Ok(repo) => {
            let dirty = primitives::is_dirty(&repo).unwrap_or(true);
            let branch = primitives::head_branch_name(&repo);
            let pushed = branch
                .as_deref()
                .and_then(|name| {
                    let local = repo.find_branch(name, git2::BranchType::Local).ok()?;
                    let upstream = local.upstream().ok()?;
                    let local_oid = local.get().target()?;
                    let upstream_oid = upstream.get().target()?;
                    let (ahead, _behind) =
                        primitives::ahead_behind(&repo, local_oid, upstream_oid).ok()?;
                    Some(ahead == 0)
                })
                .unwrap_or(false);
            WrapupGitState {
                dirty,
                branch,
                pushed,
                repo_error: None,
            }
        }
        Err(error) => {
            tracing::warn!("could not open repo at {}: {}", host_path, error);
            WrapupGitState {
                dirty: true,
                branch: None,
                pushed: false,
                repo_error: Some(error.to_string()),
            }
        }
    }
}

pub fn status_with_project_at(
    host_path: &str,
) -> Result<(StatusList, super::project::ProjectRepository), String> {
    let repo = primitives::open_at(host_path).map_err(|e| e.to_string())?;
    let status = status_in(&repo).map_err(|e| e.to_string())?;
    let project = super::project::resolve_in(&repo, host_path)?;
    Ok((status, project))
}

#[allow(dead_code)]
pub fn changed_file_list_at(
    host_path: &str,
    baseline: Baseline,
) -> Result<ChangedFileList, GitQueryError> {
    let repo = primitives::open_at(host_path).map_err(GitQueryError::Open)?;
    changed_file_list_in(&repo, &baseline, ChangedFileOrder::Path)
}

pub fn review_changed_file_list_at(
    host_path: &str,
    baseline: Baseline,
) -> Result<ChangedFileList, GitQueryError> {
    let repo = primitives::open_at(host_path).map_err(GitQueryError::Open)?;
    changed_file_list_in(&repo, &baseline, ChangedFileOrder::ReviewWeight)
}

pub fn changed_summary_at(
    host_path: &str,
    baseline: Baseline,
) -> Result<StatusSummary, GitQueryError> {
    let repo = primitives::open_at(host_path).map_err(GitQueryError::Open)?;
    let (diff, _) = diff::build_diff(&repo, &baseline, None, diff::RenameDetection::Collapse)?;
    let entries = status_stats::delta_entries(&diff);
    Ok(summarize_statuses(entries.iter().map(|entry| entry.status)))
}

pub fn commits_since_base_at(
    host_path: &str,
    base_ref: &str,
) -> Result<BranchCommitList, GitQueryError> {
    let repo = primitives::open_at(host_path).map_err(GitQueryError::Open)?;
    let Some(head) = repo.head().ok().and_then(|head| head.peel_to_commit().ok()) else {
        return Ok(BranchCommitList::default());
    };
    let Some(base) = repo
        .revparse_single(base_ref)
        .ok()
        .and_then(|object| object.peel_to_commit().ok())
    else {
        return Ok(BranchCommitList::default());
    };
    let stop = repo.merge_base(head.id(), base.id()).unwrap_or(base.id());
    let mut walk = repo.revwalk().map_err(GitQueryError::Read)?;
    walk.push(head.id()).map_err(GitQueryError::Read)?;
    walk.hide(stop).map_err(GitQueryError::Read)?;
    let mut commits = Vec::new();
    let mut truncated = false;
    for oid in walk {
        let oid = oid.map_err(GitQueryError::Read)?;
        if commits.len() == MAX_RUN_COMMITS {
            truncated = true;
            break;
        }
        let commit = repo.find_commit(oid).map_err(GitQueryError::Read)?;
        let summary = commit
            .summary()
            .ok()
            .flatten()
            .map(str::trim)
            .filter(|summary| !summary.is_empty())
            .map(str::to_string)
            .or_else(|| {
                commit
                    .message()
                    .ok()
                    .and_then(|message| message.lines().next())
                    .map(|line| line.trim().to_string())
            })
            .unwrap_or_default();
        commits.push(BranchCommit {
            short_sha: primitives::short_sha(&repo, oid),
            summary,
        });
    }
    Ok(BranchCommitList { commits, truncated })
}

/// How far the current branch is from its upstream.
///
/// `None` when there is no branch to report: an unreadable repository, an
/// unborn HEAD, or a ref name that is not representable as UTF-8. All three
/// mean "no branch", and the caller shows nothing either way.
pub fn branch_status_at(host_path: &str) -> Result<Option<BranchStatus>, GitQueryError> {
    branch_status_at_with_topology(host_path, &TopologyCache::default())
}

pub fn branch_status_at_with_topology(
    host_path: &str,
    topology: &TopologyCache,
) -> Result<Option<BranchStatus>, GitQueryError> {
    let repo = primitives::open_at(host_path).map_err(GitQueryError::Open)?;
    let head = head_info(&repo);
    let Some(name) = head.branch else {
        return Ok(None);
    };
    let Some((ahead, behind)) = ahead_behind_of(&repo, &name, topology) else {
        return Ok(Some(BranchStatus {
            name,
            ahead: 0,
            behind: 0,
            short_sha: head.short_sha,
        }));
    };
    Ok(Some(BranchStatus {
        name,
        ahead,
        behind,
        short_sha: head.short_sha,
    }))
}

/// How many files changed in the working tree, by kind.
///
/// This is the cheap read: it walks the status and stops. It never opens the
/// line-stat diff, so a caller that only wants a badge does not pay for a
/// patch pass over the repository.
pub fn summary_at(host_path: &str) -> Result<StatusSummary, GitQueryError> {
    let repo = primitives::open_at(host_path).map_err(GitQueryError::Open)?;
    Ok(summarize(&status_entries(&repo)?))
}

/// Where HEAD points, read from an open repository.
fn head_info(repo: &Repository) -> HeadInfo {
    let Ok(head) = repo.head() else {
        // An unborn HEAD: a repository with no commits yet.
        return HeadInfo::default();
    };
    let branch = head.shorthand().ok().map(|name| name.to_string());
    let short_sha = head
        .target()
        .map(|oid| primitives::short_sha(repo, oid))
        .unwrap_or_default();
    HeadInfo { branch, short_sha }
}

/// The commits the branch is ahead and behind its upstream.
///
/// `None` when the branch has no upstream, or when the distance cannot be
/// computed — both mean "not comparable", which the caller reads as zero.
fn ahead_behind_of(
    repo: &Repository,
    branch: &str,
    topology: &TopologyCache,
) -> Option<(u32, u32)> {
    let local = repo.head().ok()?.target()?;
    let upstream = primitives::upstream_oid_for_branch(repo, branch)?;
    topology.ahead_behind(repo, local, upstream).ok()
}

/// The working-tree status walk, without the line counts.
fn status_entries(repo: &Repository) -> Result<Vec<FileStatus>, GitQueryError> {
    let mut opts = StatusOptions::new();
    opts.include_untracked(true).recurse_untracked_dirs(true);
    #[cfg(test)]
    // allow-test-in-production: the counter's writer, called from the one status walk it counts.
    status_stats::status_metrics::walk();
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(GitQueryError::Read)?;
    let mut entries = Vec::new();
    for entry in statuses.iter() {
        let path = entry.path().unwrap_or("").to_string();
        if path.is_empty() {
            continue;
        }
        // `is_ignored_entry`, not `Status::is_ignored`: the latter leaves a
        // junctioned `src-tauri/target` listed as a changed file (#2193).
        if primitives::is_ignored_entry(repo, &entry) {
            continue;
        }
        let flag = entry.status();
        entries.push(FileStatus {
            status: classify_status(flag).to_string(),
            staged: is_staged(flag),
            unstaged: is_unstaged(flag),
            additions: 0,
            deletions: 0,
            path,
        });
    }
    Ok(entries)
}

/// The change kind of a status flag.
///
/// The order matters and is shared with the summary count, so the summary can
/// never report a different set than the rows it summarises (#2193).
///
/// The order and the fallback are unchanged from the pre-#2526 walk, because
/// the UI renders these labels. The fallback is not dead code: a file that
/// changed *kind* (a regular file replaced by a symlink, say) carries a
/// type-change flag, which none of the named branches match.
fn classify_status(flag: Status) -> &'static str {
    if flag.is_index_new() || flag.is_wt_new() {
        "added"
    } else if flag.is_index_modified() || flag.is_wt_modified() {
        "modified"
    } else if flag.is_index_deleted() || flag.is_wt_deleted() {
        "deleted"
    } else if flag.is_index_renamed() || flag.is_wt_renamed() {
        "renamed"
    } else {
        "untracked"
    }
}

/// The change is in the index.
fn is_staged(flag: Status) -> bool {
    flag.is_index_new()
        || flag.is_index_modified()
        || flag.is_index_deleted()
        || flag.is_index_renamed()
        || flag.is_index_typechange()
}

/// The change is in the working tree.
fn is_unstaged(flag: Status) -> bool {
    flag.is_wt_new()
        || flag.is_wt_modified()
        || flag.is_wt_deleted()
        || flag.is_wt_renamed()
        || flag.is_wt_typechange()
}

/// The counts over a status list.
fn summarize(entries: &[FileStatus]) -> StatusSummary {
    let mut summary = StatusSummary::default();
    for entry in entries {
        summary.total += 1;
        match entry.status.as_str() {
            "added" => summary.added += 1,
            "modified" => summary.modified += 1,
            "deleted" => summary.deleted += 1,
            // renamed and untracked do not affect the count display but do
            // contribute to the total.
            _ => {}
        }
    }
    summary
}

/// The counts over a list of change kinds.
///
/// This is the **one** implementation of the *change-set* counting policy
/// (issue #2527): the Node Change Set's header and its file tree both fold
/// with it, so the header and the tree cannot disagree.
///
/// The Changed Files Section counts a different list — the working-tree
/// status — and keeps its own buckets in [`summarize`]: there an untracked
/// or a renamed file counts towards the total and towards no bucket. The two
/// views therefore do not agree on a renamed or an untracked file, and they
/// are not meant to: one counts what the working tree holds, the other what
/// the node changed since it branched. The change-set buckets are:
/// - `added` counts new *and* untracked files. An untracked file is a new
///   file the agent wrote; leaving it out of the count is how a node's
///   header said "no changes" while its tree listed them.
/// - `deleted` counts removals.
/// - everything else — modified, renamed — reads as a modification.
pub(crate) fn summarize_statuses<'a>(statuses: impl IntoIterator<Item = &'a str>) -> StatusSummary {
    let mut summary = StatusSummary::default();
    for status in statuses {
        summary.total += 1;
        match status {
            "added" | "untracked" => summary.added += 1,
            "deleted" => summary.deleted += 1,
            _ => summary.modified += 1,
        }
    }
    summary
}

fn status_in(repo: &Repository) -> Result<StatusList, GitQueryError> {
    let entries = status_entries(repo)?;
    let total = entries.len();
    let summary = summarize(&entries);
    let window: Vec<&FileStatus> = entries.iter().take(MAX_CHANGED_FILES).collect();
    let counts = if window.is_empty() {
        HashMap::new()
    } else {
        let paths: HashSet<String> = window.iter().map(|entry| entry.path.clone()).collect();
        let (diff, _) = diff::build_diff(
            repo,
            &Baseline::WorkingTree,
            None,
            diff::RenameDetection::Separate,
        )?;
        status_stats::counts_for_paths(repo, &diff, &paths)
    };
    let files = window
        .into_iter()
        .map(|entry| {
            let (additions, deletions) = counts.get(&entry.path).copied().unwrap_or((0, 0));
            FileStatus {
                additions,
                deletions,
                ..entry.clone()
            }
        })
        .collect();
    Ok(StatusList {
        files,
        total,
        summary,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChangedFileOrder {
    #[allow(dead_code)]
    Path,
    ReviewWeight,
}

/// The files changed relative to a baseline, read from an open repository.
fn changed_file_list_in(
    repo: &Repository,
    baseline: &Baseline,
    order: ChangedFileOrder,
) -> Result<ChangedFileList, GitQueryError> {
    let (diff, _) = diff::build_diff(repo, baseline, None, diff::RenameDetection::Collapse)?;
    let entries = status_stats::delta_entries(&diff);
    let total = entries.len();
    let summary = summarize_statuses(entries.iter().map(|entry| entry.status));
    let mut ordered: Vec<&status_stats::DeltaEntry> = entries.iter().collect();
    match order {
        ChangedFileOrder::Path => ordered.sort_by(|left, right| left.path.cmp(&right.path)),
        ChangedFileOrder::ReviewWeight => ordered.sort_by(|left, right| {
            super::review::review_sort_key(&left.path)
                .cmp(&super::review::review_sort_key(&right.path))
        }),
    }
    let window: Vec<&status_stats::DeltaEntry> =
        ordered.into_iter().take(MAX_CHANGED_FILES).collect();
    let paths: HashSet<String> = window.iter().map(|entry| entry.path.clone()).collect();
    let counts = status_stats::counts_for_paths(repo, &diff, &paths);
    let files = window
        .into_iter()
        .map(|entry| {
            let (additions, deletions) = counts.get(&entry.path).copied().unwrap_or((0, 0));
            ChangedFile {
                path: entry.path.clone(),
                old_path: entry.old_path.clone(),
                status: entry.status.to_string(),
                additions,
                deletions,
            }
        })
        .collect();
    Ok(ChangedFileList {
        files,
        total,
        summary,
    })
}

#[cfg(test)]
#[path = "state_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "state_bench_tests.rs"]
mod bench;
