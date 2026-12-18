use std::collections::{BTreeMap, BTreeSet};

use git2::{MergeOptions, Oid, Repository, Tree};

use crate::models::{
    MeshOverlapReport, NodeOverlapStatus, OverlapFile, OverlapPair, OverlapPairConflict,
};

use super::diff::{build_diff, RenameDetection};
use super::primitives;
use super::state::{Baseline, GitQueryError, MAX_CHANGED_FILES};
use super::status_stats;

pub struct OverlapNodeInput {
    pub node_id: i64,
    pub node_name: String,
    pub repo_path: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChangedPathWindow {
    pub paths: Vec<String>,
    pub total: usize,
    pub truncated: bool,
}

fn changed_paths_in(
    repo: &Repository,
    baseline: &Baseline,
) -> Result<ChangedPathWindow, GitQueryError> {
    let (diff, _) = build_diff(repo, baseline, None, RenameDetection::Collapse)?;
    let entries = status_stats::delta_entries(&diff);
    let total = entries.len();
    let mut ordered: Vec<&status_stats::DeltaEntry> = entries.iter().collect();
    ordered.sort_by(|left, right| {
        super::review::review_sort_key(&left.path).cmp(&super::review::review_sort_key(&right.path))
    });
    let paths: Vec<String> = ordered
        .into_iter()
        .take(MAX_CHANGED_FILES)
        .map(|entry| entry.path.clone())
        .collect();
    let truncated = total > paths.len();
    Ok(ChangedPathWindow {
        paths,
        total,
        truncated,
    })
}

fn resolve_commit_oid(repo: &Repository, refname: &str) -> Option<Oid> {
    repo.revparse_single(refname)
        .ok()
        .and_then(|object| object.peel_to_commit().ok())
        .map(|commit| commit.id())
}

fn conflict_paths(
    repo: &Repository,
    ancestor: &Tree<'_>,
    ours: &Tree<'_>,
    theirs: &Tree<'_>,
) -> Result<Vec<String>, git2::Error> {
    let options = MergeOptions::new();
    let index = repo.merge_trees(ancestor, ours, theirs, Some(&options))?;
    if !index.has_conflicts() {
        return Ok(Vec::new());
    }
    let mut paths = BTreeSet::new();
    for conflict in index.conflicts()? {
        let conflict = conflict?;
        for entry in [conflict.ancestor, conflict.our, conflict.their]
            .into_iter()
            .flatten()
        {
            if let Ok(path) = std::str::from_utf8(&entry.path) {
                paths.insert(path.to_string());
            } else {
                paths.insert(String::from_utf8_lossy(&entry.path).into_owned());
            }
        }
    }
    Ok(paths.into_iter().collect())
}

fn working_tree_tree_id(repo: &Repository) -> Result<Option<Oid>, git2::Error> {
    if repo.workdir().is_none() {
        return Ok(None);
    }
    let mut index = repo.index()?;
    index.add_all(["*"].iter(), git2::IndexAddOption::DEFAULT, None)?;
    index.write_tree_to(repo).map(Some)
}

fn node_base_relation(repo: &Repository, base_oid: Option<Oid>) -> (bool, u32, bool) {
    let Ok(head) = repo.head().and_then(|head| head.peel_to_commit()) else {
        return (false, 0, false);
    };
    let Some(base_oid) = base_oid else {
        return (false, 0, false);
    };
    let Ok(base_commit) = repo.find_commit(base_oid) else {
        return (false, 0, false);
    };
    let Ok(head_tree) = head.tree() else {
        return (false, 0, false);
    };
    let Ok(base_tree) = base_commit.tree() else {
        return (false, 0, false);
    };
    let node_tree = working_tree_tree_id(repo)
        .ok()
        .flatten()
        .and_then(|oid| repo.find_tree(oid).ok());
    let node_tree = node_tree.as_ref().unwrap_or(&head_tree);
    let merge_base = repo.merge_base(head.id(), base_oid).ok();
    let (stale_base, base_commits_behind) = match merge_base {
        Some(merge_base) => {
            let (base_ahead, _) = repo
                .graph_ahead_behind(base_oid, merge_base)
                .unwrap_or((0, 0));
            (
                base_ahead > 0,
                u32::try_from(base_ahead).unwrap_or(u32::MAX),
            )
        }
        None => (false, 0),
    };
    let conflicts_with_base = merge_base
        .and_then(|oid| repo.find_commit(oid).ok())
        .and_then(|commit| commit.tree().ok())
        .map(|ancestor| {
            conflict_paths(repo, &ancestor, &base_tree, node_tree)
                .map(|paths| !paths.is_empty())
                .unwrap_or(false)
        })
        .unwrap_or(false);
    (stale_base, base_commits_behind, conflicts_with_base)
}

pub fn compute_report(
    mesh_id: i64,
    mesh_repo_path: &str,
    base_ref: &str,
    nodes: &[OverlapNodeInput],
) -> Result<MeshOverlapReport, GitQueryError> {
    let mesh_repo = primitives::open_at(mesh_repo_path).map_err(GitQueryError::Open)?;
    let base_oid = resolve_commit_oid(&mesh_repo, base_ref);
    let mut statuses = Vec::new();
    let mut files_to_nodes: BTreeMap<String, Vec<i64>> = BTreeMap::new();
    for node in nodes {
        let repo = match primitives::open_at(&node.repo_path) {
            Ok(repo) => repo,
            Err(error) => {
                statuses.push(NodeOverlapStatus {
                    node_id: node.node_id,
                    node_name: node.node_name.clone(),
                    error: Some(error.to_string()),
                    ..Default::default()
                });
                continue;
            }
        };
        let window = match changed_paths_in(&repo, &Baseline::BaseRef(base_ref.to_string())) {
            Ok(window) => window,
            Err(error) => {
                statuses.push(NodeOverlapStatus {
                    node_id: node.node_id,
                    node_name: node.node_name.clone(),
                    error: Some(error.to_string()),
                    ..Default::default()
                });
                continue;
            }
        };
        for path in &window.paths {
            files_to_nodes
                .entry(path.clone())
                .or_default()
                .push(node.node_id);
        }
        let (stale_base, base_commits_behind, conflicts_with_base) =
            node_base_relation(&repo, base_oid);
        statuses.push(NodeOverlapStatus {
            node_id: node.node_id,
            node_name: node.node_name.clone(),
            changed_files: window.total,
            listed_files: window.paths.len(),
            window_truncated: window.truncated,
            overlaps: false,
            stale_base,
            base_commits_behind,
            conflicts_with_base,
            error: None,
        });
    }

    let files: Vec<OverlapFile> = files_to_nodes
        .into_iter()
        .filter(|(_, node_ids)| node_ids.len() > 1)
        .map(|(path, node_ids)| OverlapFile {
            path,
            node_ids: node_ids.into_iter().map(|id| id as i32).collect(),
        })
        .collect();
    let overlapping_node_ids: BTreeSet<i64> = files
        .iter()
        .flat_map(|file| file.node_ids.iter().map(|id| i64::from(*id)))
        .collect();
    for status in &mut statuses {
        status.overlaps = overlapping_node_ids.contains(&status.node_id);
    }

    let mut pair_paths: BTreeMap<(i64, i64), Vec<String>> = BTreeMap::new();
    for file in &files {
        for left in 0..file.node_ids.len() {
            for right in (left + 1)..file.node_ids.len() {
                let left_id = i64::from(file.node_ids[left]);
                let right_id = i64::from(file.node_ids[right]);
                let key = if left_id <= right_id {
                    (left_id, right_id)
                } else {
                    (right_id, left_id)
                };
                pair_paths.entry(key).or_default().push(file.path.clone());
            }
        }
    }
    let pairs: Vec<OverlapPair> = pair_paths
        .into_iter()
        .map(|((node_a_id, node_b_id), mut shared_paths)| {
            shared_paths.sort();
            shared_paths.dedup();
            OverlapPair {
                node_a_id,
                node_b_id,
                shared_paths,
            }
        })
        .collect();

    Ok(MeshOverlapReport {
        mesh_id,
        base_ref: base_ref.to_string(),
        base_ref_available: base_oid.is_some(),
        nodes: statuses,
        files,
        pairs,
    })
}

pub fn pair_conflict(
    node_a_id: i64,
    node_b_id: i64,
    repo_path_a: &str,
    repo_path_b: &str,
) -> Result<OverlapPairConflict, GitQueryError> {
    let repo_a = primitives::open_at(repo_path_a).map_err(GitQueryError::Open)?;
    let repo_b = primitives::open_at(repo_path_b).map_err(GitQueryError::Open)?;
    let empty = || OverlapPairConflict {
        node_a_id,
        node_b_id,
        conflicts: false,
        conflicting_paths: Vec::new(),
    };
    let Ok(head_a) = repo_a.head().and_then(|head| head.peel_to_commit()) else {
        return Ok(empty());
    };
    let Ok(head_b_oid) = repo_b
        .head()
        .and_then(|head| head.peel_to_commit())
        .map(|commit| commit.id())
    else {
        return Ok(empty());
    };
    let Ok(head_b) = repo_a.find_commit(head_b_oid) else {
        return Ok(empty());
    };
    let Some(merge_base) = repo_a.merge_base(head_a.id(), head_b.id()).ok() else {
        return Ok(empty());
    };
    let ancestor = repo_a
        .find_commit(merge_base)
        .map_err(GitQueryError::Read)?
        .tree()
        .map_err(GitQueryError::Read)?;
    let tree_a_oid = working_tree_tree_id(&repo_a)
        .map_err(GitQueryError::Read)?
        .unwrap_or_else(|| head_a.tree_id());
    let tree_b_oid = working_tree_tree_id(&repo_b)
        .map_err(GitQueryError::Read)?
        .unwrap_or_else(|| head_b.tree_id());
    let tree_a = repo_a.find_tree(tree_a_oid).map_err(GitQueryError::Read)?;
    let tree_b = repo_a.find_tree(tree_b_oid).map_err(GitQueryError::Read)?;
    let conflicting_paths =
        conflict_paths(&repo_a, &ancestor, &tree_a, &tree_b).map_err(GitQueryError::Read)?;
    Ok(OverlapPairConflict {
        node_a_id,
        node_b_id,
        conflicts: !conflicting_paths.is_empty(),
        conflicting_paths,
    })
}

#[cfg(test)]
#[path = "overlap_tests.rs"]
mod tests;
