//! Issue dependency filtering for Circuit triggers.
use crate::services::github::{parse_blocked_by_for, repo_slug_of_issue_url, Issue};
use std::collections::HashSet;

pub(crate) fn unresolved_blockers(
    issue: &Issue,
    open_issue_numbers: &HashSet<i64>,
    known_issue_numbers: &[i64],
) -> Option<Vec<i64>> {
    let repo = repo_slug_of_issue_url(&issue.html_url);
    let blockers = parse_blocked_by_for(&issue.body, repo.as_deref());
    let unresolved: Vec<i64> = blockers
        .into_iter()
        .filter(|b| open_issue_numbers.contains(b) || known_issue_numbers.contains(b))
        .collect();
    if unresolved.is_empty() {
        None
    } else {
        Some(unresolved)
    }
}
