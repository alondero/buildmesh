//! Sibling tests for the cross-repository `Blocked by` filtering in
//! `services::github::issues`.
//!
//! Run with: cd src-tauri && cargo test services::github::issues_tests
use super::*;

#[test]
fn parse_blocked_by_for_drops_a_blocker_from_another_repository() {
    let body = "**Blocked by**\n----------\n\n*   [Upstream fix #481](https://github.com/other/repo/issues/481)\n";
    assert!(parse_blocked_by_for(body, Some("alondero/buildmesh")).is_empty());
}

#[test]
fn parse_blocked_by_for_keeps_bare_and_local_references() {
    let body = "**Blocked by**\n----------\n\n*   #12\n*   [Local #481](https://github.com/alondero/buildmesh/issues/481)\n*   /issues/9\n";
    assert_eq!(
        parse_blocked_by_for(body, Some("alondero/buildmesh")),
        vec![12, 481, 9]
    );
}

#[test]
fn repo_slug_of_issue_url_reads_owner_and_name() {
    assert_eq!(
        repo_slug_of_issue_url("https://github.com/alondero/buildmesh/issues/481").as_deref(),
        Some("alondero/buildmesh")
    );
    assert_eq!(
        repo_slug_of_issue_url("https://github.com/alondero/buildmesh/pull/4"),
        None
    );
    assert_eq!(repo_slug_of_issue_url("/issues/481"), None);
}
