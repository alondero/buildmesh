//! The diff engine, off the IPC boundary (issue #2527).
//!
//! A `#[command]` is an adapter: validate, call one service or `db::`
//! function, map the error to `String`. The diff view needed more than that
//! — it needed a diff engine — so the engine moved here, out of
//! `commands/diff.rs`, and the command layer became the adapter it is
//! supposed to be.
//!
//! The split:
//!
//! - [`engine`] — the line diff, the hunk grouping, the baseline walk and
//!   the counts-only walk.
//! - [`highlight`] — the syntect themes and the HTML escaping rules.
//! - [`baseline`] — which repository and which ref a change set is read
//!   against.
//! - [`cancel`] — the per-node cancellation registry.
//!
//! The **status counts** over a change set are not here: they are a git fact,
//! so they live with the git read that produces the list —
//! [`crate::git::state::summarize_statuses`] is the one implementation of the
//! change-set counting policy, and [`node_changed_summary`] folds the very
//! same list the file tree renders (issue #2527, Move B). The line totals a
//! caller wants without hunks — [`node_change_counts`] — are here, walking
//! the same baseline and splitting lines the same way (issue #2726).
//!
//! The git side of the diff — the baseline tree, the delta walk and the
//! line counts — stays in [`crate::git`], which owns every `git2` use. The
//! merge-base rule of ADR 0005 has exactly one definition in the crate,
//! [`crate::git::diff::resolve_base_tree`], and both readers hang off that
//! one seam.
//!
//! The line diff, grouping, headers and escaping are unchanged. The default
//! hunk rendering is lean: `old_highlighted` / `new_highlighted` stay empty
//! because no current client reads them, while per-line `lines_highlighted`
//! is preserved (issue #2726). The wire types (`models::DiffResult` and
//! friends) keep their shape.

pub mod baseline;
pub mod cancel;
pub mod engine;
pub mod highlight;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::git::state::{ChangedFileList, StatusSummary};
use crate::models::{DiffCounts, DiffResult, FileDiff};

use cancel::DIFF_CANCELLED;

/// Why a diff read failed.
#[derive(Debug)]
pub enum DiffError {
    /// The node or mesh row could not be read.
    Db(String),
    /// The repository could not be read.
    Git(String),
    /// A fresher request for the same node cancelled this one.
    Cancelled,
    /// The requested path was not a repository-relative path.
    InvalidPath,
}

impl std::fmt::Display for DiffError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DiffError::Db(message) => write!(f, "{message}"),
            DiffError::Git(message) => write!(f, "{message}"),
            // A fixed sentinel, not a rendered message, so a caller can tell
            // cancellation from a real failure. The banner swallows the
            // enrichment error; the overlay relies on its AbortSignal.
            DiffError::Cancelled => write!(f, "{DIFF_CANCELLED}"),
            DiffError::InvalidPath => write!(f, "invalid path"),
        }
    }
}

impl std::error::Error for DiffError {}

/// Diff two files on disk.
///
/// Offloaded by the caller: the file reads and the per-line syntect pass per
/// hunk are CPU/IO work that would otherwise park a Tauri async worker
pub fn diff_files(
    old_path: &str,
    new_path: &str,
    include_large: bool,
) -> Result<DiffResult, DiffError> {
    let old_bytes = metadata_len_of(old_path);
    let new_bytes = metadata_len_of(new_path);
    if !include_large && old_bytes + new_bytes > engine::MAX_DIFF_COMBINED_BYTES {
        return Ok(DiffResult {
            files: vec![FileDiff {
                path: new_path.to_string(),
                large: true,
                old_bytes,
                new_bytes,
                ..Default::default()
            }],
        });
    }
    let old_content = std::fs::read_to_string(old_path).unwrap_or_default();
    let new_content = std::fs::read_to_string(new_path).unwrap_or_default();
    if !include_large
        && engine::count_lines(old_content.as_bytes()) + engine::count_lines(new_content.as_bytes())
            > engine::MAX_DIFF_COMBINED_LINES
    {
        return Ok(DiffResult {
            files: vec![FileDiff {
                path: new_path.to_string(),
                large: true,
                old_bytes: old_content.len(),
                new_bytes: new_content.len(),
                ..Default::default()
            }],
        });
    }
    let lines = engine::compute_file_diff(&old_content, &new_content);
    let additions = lines.iter().filter(|l| l.line_type == "add").count();
    let deletions = lines.iter().filter(|l| l.line_type == "remove").count();
    let groups = engine::group_into_hunks(&lines, engine::CONTEXT_LINES);
    let hunks = groups
        .iter()
        .map(|group| engine::build_hunk(group, new_path))
        .collect();

    Ok(DiffResult {
        files: vec![FileDiff {
            path: new_path.to_string(),
            hunks,
            additions,
            deletions,
            old_bytes: old_content.len(),
            new_bytes: new_content.len(),
            ..Default::default()
        }],
    })
}

/// Diff a single file against `HEAD`.
pub fn file_against_head(
    repo_path: &str,
    file_path: &str,
    include_large: bool,
) -> Result<DiffResult, DiffError> {
    let head = crate::git::diff::head_file_at(repo_path, file_path)
        .map_err(|e| DiffError::Git(e.to_string()))?;

    let old_content = head.content.as_deref().unwrap_or("");
    let new_bytes = metadata_len_of(head.root.join(file_path));
    if !include_large && old_content.len() + new_bytes > engine::MAX_DIFF_COMBINED_BYTES {
        return Ok(DiffResult {
            files: vec![FileDiff {
                path: file_path.to_string(),
                large: true,
                old_bytes: old_content.len(),
                new_bytes,
                ..Default::default()
            }],
        });
    }

    let current_content = std::fs::read_to_string(head.root.join(file_path)).unwrap_or_default();

    if !include_large
        && engine::count_lines(old_content.as_bytes())
            + engine::count_lines(current_content.as_bytes())
            > engine::MAX_DIFF_COMBINED_LINES
    {
        return Ok(DiffResult {
            files: vec![FileDiff {
                path: file_path.to_string(),
                large: true,
                old_bytes: old_content.len(),
                new_bytes: current_content.len(),
                ..Default::default()
            }],
        });
    }
    let lines = engine::compute_file_diff(old_content, &current_content);
    let additions = lines.iter().filter(|l| l.line_type == "add").count();
    let deletions = lines.iter().filter(|l| l.line_type == "remove").count();
    let groups = engine::group_into_hunks(&lines, engine::CONTEXT_LINES);
    let hunks = groups
        .iter()
        .map(|group| engine::build_hunk(group, file_path))
        .collect();

    Ok(DiffResult {
        files: vec![FileDiff {
            path: file_path.to_string(),
            hunks,
            additions,
            deletions,
            old_bytes: old_content.len(),
            new_bytes: current_content.len(),
            ..Default::default()
        }],
    })
}

fn metadata_len_of(path: impl AsRef<std::path::Path>) -> usize {
    std::fs::metadata(path)
        .map(|m| m.len() as usize)
        .unwrap_or(0)
}

/// Every file an Agent Node changed since it branched — committed *and*
/// uncommitted (ADR 0005) — with its per-file diff.
///
/// This is the **Node Change Set** (CONTEXT.md): the files the node touched
/// since it branched, each with the hunks that changed.
///
/// The walk is cancellable: a fresher request for the same node flips the
/// prior flag, so a stale walk exits at its next poll (issue #1181).
pub fn node_change_set(node_id: i64) -> Result<Vec<FileDiff>, DiffError> {
    node_change_set_of(node_id, None, false)
}

pub fn node_file_change_set(
    node_id: i64,
    file_path: &str,
    include_large: bool,
) -> Result<Vec<FileDiff>, DiffError> {
    node_change_set_of(node_id, Some(file_path), include_large)
}

/// The files an Agent Node changed since it branched — committed *and*
/// uncommitted — as lightweight status entries.
pub fn node_changed_files(node_id: i64) -> Result<ChangedFileList, DiffError> {
    let baseline = node_baseline(node_id)?;
    crate::git::state::changed_file_list_at(
        &baseline.repo_path,
        crate::git::state::Baseline::BaseRef(baseline.base_ref.clone()),
    )
    .map_err(|e| DiffError::Git(e.to_string()))
}

/// The counts over the files an Agent Node changed since it branched.
pub fn node_changed_summary(node_id: i64) -> Result<StatusSummary, DiffError> {
    let baseline = node_baseline(node_id)?;
    crate::git::state::changed_summary_at(
        &baseline.repo_path,
        crate::git::state::Baseline::BaseRef(baseline.base_ref.clone()),
    )
    .map_err(|e| DiffError::Git(e.to_string()))
}

/// The total added/removed lines in an Agent Node's change set.
///
/// This is the turn-finished banner's read. It walks the same merge-base
/// change set and counts with the same line-splitting rules as
/// [`node_change_set`], but it never groups lines into hunks or runs syntect
/// — the banner shows only two numbers (issue #2726). A fresh request for
/// the same node cancels the prior walk through the same per-node registry.
pub fn node_change_counts(node_id: i64) -> Result<DiffCounts, DiffError> {
    let token = cancel::acquire_diff_cancel(node_id);
    let _guard = cancel::DiffCancelGuard::new(node_id, Arc::clone(&token));
    if token.load(Ordering::SeqCst) {
        return Err(DiffError::Cancelled);
    }
    let baseline = node_baseline(node_id)?;
    engine::diff_counts_against_base(&baseline.repo_path, &baseline.base_ref, Some(&token))
}

/// The change set of a node, optionally restricted to one path.
fn node_change_set_of(
    node_id: i64,
    only: Option<&str>,
    include_large: bool,
) -> Result<Vec<FileDiff>, DiffError> {
    let token = cancel::acquire_diff_cancel(node_id);
    let _guard = cancel::DiffCancelGuard::new(node_id, Arc::clone(&token));
    if token.load(Ordering::SeqCst) {
        return Err(DiffError::Cancelled);
    }
    let baseline = node_baseline(node_id)?;
    let result = if include_large {
        engine::diff_against_base_with_options(
            &baseline.repo_path,
            &baseline.base_ref,
            only,
            Some(&token),
            true,
        )?
    } else {
        engine::diff_against_base(&baseline.repo_path, &baseline.base_ref, only, Some(&token))?
    };
    Ok(result.files)
}

/// The node's repository and the ref its change set is measured against.
fn node_baseline(node_id: i64) -> Result<baseline::NodeBaseline, DiffError> {
    let node =
        crate::db::get_agent_node_by_id(node_id).map_err(|e| DiffError::Db(e.to_string()))?;
    Ok(baseline::node_baseline(&node))
}

/// Test-only counters for the work a diff read performs (issue #2726).
///
/// The banner must read line totals without constructing a hunk or running a
/// syntax highlight. These counters are the seam its work-counter test reads,
/// so "discard the full diff later" cannot masquerade as "never built it".
#[cfg(test)] // allow-test-in-production: the counters are the seam the counts-only banner test reads.
pub(crate) mod work_metrics {
    use std::cell::Cell;

    thread_local! {
        static COUNTS: Cell<[usize; 3]> = const { Cell::new([0; 3]) };
    }

    fn increment(index: usize) {
        COUNTS.with(|counts| {
            let mut value = counts.get();
            value[index] += 1;
            counts.set(value);
        });
    }

    /// A hunk was constructed.
    pub fn hunk() {
        increment(0);
    }

    /// A whole-hunk old/new HTML side was highlighted.
    pub fn side_highlight() {
        increment(1);
    }

    /// A per-line highlight pass ran.
    pub fn line_highlight() {
        increment(2);
    }

    /// `[hunks, side highlights, line highlights]` since the last read.
    pub fn take() -> [usize; 3] {
        COUNTS.with(|counts| counts.replace([0; 3]))
    }
}
