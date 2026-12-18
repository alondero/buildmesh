//! Per-agent git inspection routes.
//!
//! These power the mobile "Changes" view: a tree of edited files, a +/~/-
//! summary in the header, and an inline diff for each tapped file. All
//! routes resolve against the agent node's worktree (its `path` column),
//! so they work whether the agent runs in-place or in a `git worktree`.
//!
//! **Threading model (issue #762):** every backing Tauri command was moved
//! onto the blocking pool via `crate::commands::run_blocking`. The routes
//! here `.await` the async wrapper so the actual libgit2 work runs on
//! `tauri::async_runtime::spawn_blocking`'s pool rather than the bounded
//! tokio worker pool — mirroring the desktop fix and keeping mobile
//! sessions from parking their accept-loop worker on a stalled
//! `Repository::open` (e.g. WSL UNC path with paused VM).

use crate::db;
use crate::http::read_status::{read_response, serialized_or_500};
use crate::http::response::Response;
use crate::http::router::ParsedRequest;
use crate::read_outcome::ReadOutcome;

/// The branch an agent node's worktree is on.
///
/// A typed body rather than an anonymous JSON literal, so the canonical
/// mobile-route fixture (issue #2318) can be built from the same type the
/// route sends and a rename is caught by the fixture gate.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export, export_to = "GitBranchResponse.ts")]
pub struct GitBranchResponse {
    /// The branch name, exactly as the worktree reports it.
    pub branch: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export, export_to = "MeshGitHubUrl.ts")]
pub struct MeshGitHubUrl {
    pub url: Option<String>,
}

/// Whether the GitHub CLI is authenticated on the desktop.
///
/// A typed body rather than an anonymous JSON literal, so the canonical
/// mobile-route fixture (issue #2318) can be built from the same type the
/// route sends and a rename is caught by the fixture gate.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export, export_to = "GitHubAuthStatus.ts")]
pub struct GitHubAuthStatus {
    /// `true` when `gh auth status` reports a usable account.
    pub ok: bool,
}

/// Resolve the node a per-agent git route is about, or the response to answer
/// with instead.
///
/// Issue #2330: three routes here used `if db::get_agent_node_by_id(agent_id)
/// .is_err() { 404 }`, so a failed read was reported as a deleted agent. The
/// Changes view would then drop the node's diff history on a transient fault.
/// Only a successful query matching no row is absence.
fn require_agent(agent_id: i64) -> Result<crate::models::AgentNode, Response> {
    let outcome = ReadOutcome::<crate::models::AgentNode>::absent_or_unavailable(
        db::get_agent_node_by_id(agent_id),
    );
    match outcome {
        ReadOutcome::Present(node) => Ok(node),
        _ => Err(read_response(
            &outcome
                .failure()
                .expect("a non-Present outcome has a failure"),
            "Agent not found",
        )),
    }
}

/// `GET /api/agents/{id}/git/status` — the file-by-file tree of everything the
/// node changed since it branched (ADR 0005), so it agrees with the per-file
/// `/diff` endpoint below. Empty list for a node with no changes since base.
pub async fn status(req: &ParsedRequest) -> Response {
    let agent_id = req.id0();
    if let Err(response) = require_agent(agent_id) {
        return response;
    }
    match crate::commands::diff::node_changed_files(agent_id).await {
        Ok(list) => status_response(list),
        Err(e) => Response::json_error("500 Internal Server Error", &e),
    }
}

fn status_response(list: crate::commands::git::ChangedFileList) -> Response {
    let review = list.review.clone().unwrap_or_default();
    serialized_or_500("200 OK", &list.files)
        .with_header("X-Buildmesh-Changed-Files-Total", list.total.to_string())
        .with_header(
            "X-Buildmesh-Changed-Files-Truncated",
            (list.files.len() < list.total).to_string(),
        )
        .with_header(
            "X-Buildmesh-Review-Reading-Files",
            review.reading_files.to_string(),
        )
        .with_header(
            "X-Buildmesh-Review-Reading-Additions",
            review.reading_additions.to_string(),
        )
        .with_header(
            "X-Buildmesh-Review-Reading-Deletions",
            review.reading_deletions.to_string(),
        )
        .with_header(
            "X-Buildmesh-Review-Mechanical-Files",
            review.mechanical_files.to_string(),
        )
        .with_header(
            "X-Buildmesh-Review-Mechanical-Additions",
            review.mechanical_additions.to_string(),
        )
        .with_header(
            "X-Buildmesh-Review-Mechanical-Deletions",
            review.mechanical_deletions.to_string(),
        )
        .with_header(
            "X-Buildmesh-Review-Suggest-Split",
            review.suggest_split.to_string(),
        )
        .with_header("X-Buildmesh-Review-Split-Prompt", review.split_prompt)
}

/// `GET /api/agents/{id}/git/summary` — `{total, added, modified, deleted}`
/// counts, folded from the same since-branch list as `/git/status` so the
/// header and the tree agree.
pub async fn summary(req: &ParsedRequest) -> Response {
    let agent_id = req.id0();
    if let Err(response) = require_agent(agent_id) {
        return response;
    }
    match crate::commands::diff::node_changed_summary(agent_id).await {
        Ok(summary) => serialized_or_500("200 OK", &summary),
        Err(e) => Response::json_error("500 Internal Server Error", &e),
    }
}

/// `GET /api/agents/{id}/git/branch` — current branch name.
pub async fn branch(req: &ParsedRequest) -> Response {
    let agent_id = req.id0();
    // A node row that cannot be read is unavailability, not absence (#2330).
    if let Err(response) = require_agent(agent_id) {
        return response;
    }
    match crate::commands::pr::get_current_branch(agent_id).await {
        Ok(name) => serialized_or_500("200 OK", &GitBranchResponse { branch: name }),
        Err(e) => Response::json_error("404 Not Found", &e),
    }
}

/// `GET /api/agents/{id}/diff?path=<relative-file-path>` — file diff against
/// the agent's merge-base with its mesh `base_ref` (ADR 0005), so committed and
/// uncommitted agent work both show. Rendered server-side via
/// `commands::diff::diff_node_file_against_base` so the mobile UI gets
/// pre-highlighted hunks ready to display.
pub async fn diff(req: &ParsedRequest) -> Response {
    let agent_id = req.id0();
    let file_path = req.query_param("path").unwrap_or_default();
    if file_path.is_empty() {
        return Response::json_error("400 Bad Request", "Missing ?path=");
    }
    // Defense against a request like `?path=../../etc/passwd` — the diff
    // command lives inside the agent's worktree, but any caller using a
    // relative-up path could break out. Reject path traversal.
    if file_path
        .split(['/', '\\'])
        .any(|seg| seg == ".." || seg.is_empty())
    {
        return Response::json_error("400 Bad Request", "Invalid path");
    }
    if let Err(response) = require_agent(agent_id) {
        return response;
    }
    let include_large = matches!(
        req.query_param("include_large").as_deref(),
        Some("1") | Some("true")
    );
    match crate::commands::diff::diff_node_file_against_base(
        agent_id,
        file_path,
        Some(include_large),
    )
    .await
    {
        Ok(diff) => serialized_or_500("200 OK", &diff),
        Err(e) => Response::json_error("500 Internal Server Error", &e),
    }
}

pub async fn github_url(req: &ParsedRequest) -> Response {
    let mesh_id = req.id0();
    let resolved = crate::blocking::run_blocking_typed("http_mesh_github_url", move || {
        match ReadOutcome::<crate::models::Mesh>::absent_or_unavailable(db::get_mesh_by_id(mesh_id))
        {
            ReadOutcome::Present(mesh) => Ok(
                crate::services::github::repository::github_url_for_mesh(&mesh),
            ),
            other => Err(other
                .failure()
                .expect("a non-Present outcome has a failure")),
        }
    })
    .await;
    match resolved {
        Ok(Ok(url)) => serialized_or_500("200 OK", &MeshGitHubUrl { url }),
        Ok(Err(e)) => Response::json_error("500 Internal Server Error", &e),
        Err(failure) => read_response(&failure, "Mesh not found"),
    }
}

/// `GET /api/gh/auth` — whether `gh auth status` is happy on this host.
/// Used to gate the mobile "Create PR" button.
pub async fn gh_auth(_req: &ParsedRequest) -> Response {
    // Await the async wrapper so the blocking auth HTTPS GET runs on the
    // blocking pool, not this route's Tauri async-runtime worker.
    let ok = crate::commands::github::check_gh_auth().await;
    let body = serde_json::to_string(&GitHubAuthStatus { ok }).unwrap_or_else(|_| "{}".to_string());
    Response::json("200 OK", body)
}

#[cfg(test)]
#[path = "git_tests.rs"]
mod tests;
