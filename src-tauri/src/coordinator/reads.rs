use serde_json::{json, Value};

use super::enrichment;
use crate::db;
use crate::models::{AgentNode, FileDiff, Mesh, SessionStatus};
use crate::secret_scrubber::SecretScrubber;
use crate::services::github::feeds;
use crate::services::github::repository::resolve_github_owner_repo;
use crate::services::github::GitHubClient;

const LIST_BODY_BYTES: usize = 60_000;
const LIST_BODY_MIN_BYTES: usize = 300;
const LIST_LIMIT: usize = 100;
const LIST_LIMIT_MAX: usize = 1_000;
const RECENT_COMMANDS: usize = 20;
const RECENT_PROMPTS: usize = 5;
const COMMAND_BYTES: usize = 300;
const PROMPT_BYTES: usize = 1_500;
const LOAD_WINDOW_SECS: u32 = 300;

pub(crate) fn clip(text: &str, cap: usize) -> Option<String> {
    const GAP: &str = "\n[… shortened …]\n";
    if text.len() <= cap {
        return None;
    }
    let side = cap.saturating_sub(GAP.len()) / 2;
    let mut head = side;
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    let mut tail = text.len() - side;
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    Some(format!("{}{GAP}{}", &text[..head], &text[tail..]))
}

pub(crate) fn fair_cap(mut lengths: Vec<usize>, budget: usize) -> usize {
    lengths.sort_unstable();
    let mut remaining = budget;
    let count = lengths.len();
    for (index, length) in lengths.into_iter().enumerate() {
        let share = remaining / (count - index);
        if length > share {
            return share;
        }
        remaining -= length;
    }
    usize::MAX
}

fn missing(what: &str, id: i64, error: rusqlite::Error) -> String {
    match error {
        rusqlite::Error::QueryReturnedNoRows => format!("{what} {id} does not exist"),
        other => other.to_string(),
    }
}

fn node(node_id: i64) -> Result<AgentNode, String> {
    db::get_agent_node_by_id(node_id).map_err(|error| missing("Agent Node", node_id, error))
}

fn mesh(mesh_id: i64) -> Result<Mesh, String> {
    db::get_mesh_by_id(mesh_id).map_err(|error| missing("Mesh", mesh_id, error))
}

fn github(mesh_id: i64) -> Result<(GitHubClient, String, String), String> {
    let (owner, repo) = resolve_github_owner_repo(&mesh(mesh_id)?)?;
    let client = GitHubClient::new().map_err(|error| error.to_string())?;
    Ok((client, owner, repo))
}

fn shorten_bodies(feed: &mut Value, full_text: &str) {
    let Some(items) = feed["items"].as_array_mut() else {
        return;
    };
    let lengths = items
        .iter()
        .map(|item| item["body"].as_str().map_or(0, str::len))
        .collect();
    let cap = fair_cap(lengths, LIST_BODY_BYTES).max(LIST_BODY_MIN_BYTES);
    let mut shortened = false;
    for item in items {
        if let Some(body) = item["body"].as_str().and_then(|body| clip(body, cap)) {
            item["body"] = json!(body);
            item["body_shortened"] = json!(true);
            shortened = true;
        }
    }
    if shortened {
        feed["note"] = json!(full_text);
    }
}

fn listed(mut feed: Value, matched: usize, full_text: &str) -> Value {
    shorten_bodies(&mut feed, full_text);
    json!({ "feed": feed, "matched_before_limit": matched })
}

fn limit_or_default(limit: Option<usize>) -> usize {
    limit.unwrap_or(LIST_LIMIT).clamp(1, LIST_LIMIT_MAX)
}

pub(crate) fn issues(
    mesh_id: i64,
    open: Option<bool>,
    label: Option<&str>,
    limit: Option<usize>,
) -> Result<Value, String> {
    mesh(mesh_id)?;
    let mut feed = feeds::get_repo_issues_filtered_blocking(mesh_id, open)?;
    if let Some(label) = label {
        feed.items.retain(|issue| {
            issue
                .labels
                .iter()
                .any(|name| name.eq_ignore_ascii_case(label))
        });
    }
    let matched = feed.items.len();
    feed.items.truncate(limit_or_default(limit));
    Ok(listed(
        json!(feed),
        matched,
        "Long bodies are shortened here; read one issue for its whole body and its comments.",
    ))
}

pub(crate) fn pull_requests(
    mesh_id: i64,
    closed: bool,
    limit: Option<usize>,
) -> Result<Value, String> {
    mesh(mesh_id)?;
    let state = if closed { "closed" } else { "open" };
    let mut feed = feeds::get_all_repo_pulls_blocking(mesh_id, state.to_string())?;
    let matched = feed.items.len();
    feed.items.truncate(limit_or_default(limit));
    Ok(listed(
        json!(feed),
        matched,
        "Long bodies are shortened here; read one pull request for its whole body, checks and reviews.",
    ))
}

pub(crate) fn issue(mesh_id: i64, number: i64) -> Result<Value, String> {
    let (client, owner, repo) = github(mesh_id)?;
    client
        .issue_thread(&owner, &repo, number)
        .map_err(|error| error.to_string())
}

pub(crate) fn pull_request(mesh_id: i64, number: i64, path: Option<&str>) -> Result<Value, String> {
    let (client, owner, repo) = github(mesh_id)?;
    let files = client.list_pr_files_paged(&owner, &repo, number);
    if let Some(path) = path {
        let files = files.map_err(|error| error.to_string())?;
        let file = files
            .items
            .into_iter()
            .find(|file| file.filename == path || file.previous_filename.as_deref() == Some(path))
            .ok_or_else(|| {
                format!(
                    "{path} is not in the changed files GitHub returned for pull request {number}"
                )
            })?;
        let note = file
            .patch
            .is_empty()
            .then_some("GitHub returned no patch: the file is binary, very large or only renamed");
        return Ok(json!({ "number": number, "file": file, "note": note }));
    }
    let mut thread = client
        .pull_request_thread(&owner, &repo, number)
        .map_err(|error| error.to_string())?;
    thread["files"] = match files {
        Ok(page) => json!({
            "complete": page.completeness.complete,
            "items": page.items.iter().map(|file| json!({
                "path": file.filename,
                "old_path": file.previous_filename,
                "status": file.status,
                "additions": file.additions,
                "deletions": file.deletions,
            })).collect::<Vec<_>>(),
        }),
        Err(error) => json!({ "unavailable": error.to_string() }),
    };
    Ok(thread)
}

fn unified(file: &FileDiff) -> String {
    let mut text = String::new();
    for hunk in &file.hunks {
        text.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            hunk.old_start, hunk.old_lines, hunk.new_start, hunk.new_lines
        ));
        for line in &hunk.lines {
            text.push(match line.line_type.as_str() {
                "add" => '+',
                "remove" => '-',
                _ => ' ',
            });
            text.push_str(line.content.trim_end_matches(['\r', '\n']));
            text.push('\n');
        }
    }
    text
}

fn node_diff(node: &AgentNode, path: &str) -> Result<Value, String> {
    let baseline = crate::diff::baseline::node_baseline(node);
    let diff = crate::diff::engine::diff_against_base_with_options(
        &baseline.repo_path,
        &baseline.base_ref,
        Some(path),
        None,
        false,
    )
    .map_err(|error| error.to_string())?;
    if diff.files.is_empty() {
        return Err(format!("Agent Node {} has not changed {path}", node.id));
    }
    let files: Vec<_> = diff
        .files
        .iter()
        .map(|file| {
            if file.large {
                return json!({
                    "path": file.path,
                    "status": file.status,
                    "too_large": true,
                    "old_bytes": file.old_bytes,
                    "new_bytes": file.new_bytes,
                    "note": "This diff is over Buildmesh's size limit and is not returned.",
                });
            }
            json!({
                "path": file.path,
                "old_path": file.old_path,
                "status": file.status,
                "additions": file.additions,
                "deletions": file.deletions,
                "binary": file.binary,
                "diff": SecretScrubber::scrub(&unified(file)),
            })
        })
        .collect();
    Ok(json!({ "node_id": node.id, "base_ref": baseline.base_ref, "files": files }))
}

fn recent<T>(items: &[T], count: usize) -> &[T] {
    &items[items.len().saturating_sub(count)..]
}

pub(crate) fn node_changes(node_id: i64, path: Option<&str>) -> Result<Value, String> {
    let node = node(node_id)?;
    if let Some(path) = path {
        return node_diff(&node, path);
    }
    let record = crate::services::node_run_record::read_blocking(node_id)
        .map_err(|error| error.to_string())?;
    let files = match crate::diff::node_changed_files(node_id) {
        Ok(list) => json!({
            "total": list.total,
            "items": list.files.iter().map(|file| json!({
                "path": file.path,
                "old_path": file.old_path,
                "status": file.status,
                "additions": file.additions,
                "deletions": file.deletions,
                "binary": file.binary,
            })).collect::<Vec<_>>(),
        }),
        Err(error) => json!({ "unavailable": error.to_string() }),
    };
    let work = record.transcript.as_ref().map(|transcript| {
        json!({
            "prompts": recent(&transcript.prompts, RECENT_PROMPTS).iter()
                .map(|prompt| clip(prompt, PROMPT_BYTES).unwrap_or_else(|| prompt.clone()))
                .collect::<Vec<_>>(),
            "commands": recent(&transcript.commands, RECENT_COMMANDS).iter().map(|command| json!({
                "command": clip(&command.command, COMMAND_BYTES)
                    .unwrap_or_else(|| command.command.clone()),
                "kind": command.kind,
                "status": command.status,
                "exit_code": command.exit_code,
            })).collect::<Vec<_>>(),
            "earlier_prompts_omitted": transcript.truncated_prompts
                || transcript.prompts.len() > RECENT_PROMPTS,
            "earlier_commands_omitted": transcript.truncated_commands
                || transcript.commands.len() > RECENT_COMMANDS,
        })
    });
    Ok(json!({
        "node_id": node.id,
        "name": node.name,
        "status": node.status,
        "branch": node.branch,
        "base_ref": crate::diff::baseline::node_baseline(&node).base_ref,
        "files": files,
        "commits": record.commits,
        "commits_truncated": record.commits_truncated,
        "repository_error": record.repository_error,
        "work": work,
        "work_unavailable": record.transcript_unavailable,
    }))
}

pub(crate) fn node_report(node_id: i64) -> Result<Value, String> {
    let node = node(node_id)?;
    let report = enrichment::assistant_report(&node).map(|report| report.text);
    let note = report
        .is_none()
        .then_some("Buildmesh cannot read a last message for this node");
    Ok(json!({
        "node_id": node.id,
        "name": node.name,
        "status": node.status,
        "needs_feedback": node.status == SessionStatus::AwaitingInput,
        "last_message": report,
        "note": note,
    }))
}

pub(crate) fn circuits(mesh_id: i64, runs: i64) -> Result<Value, String> {
    mesh(mesh_id)?;
    let probe = crate::services::circuit_control::list_probe(mesh_id, Some(runs))
        .map_err(|error| error.to_string())?;
    let circuits: Vec<_> = probe
        .circuits
        .iter()
        .map(|entry| {
            let runs: Vec<_> = entry
                .runs
                .iter()
                .map(|detail| {
                    json!({
                        "run_id": detail.run.id,
                        "state": detail.run.state,
                        "trigger": detail.run.trigger_identity,
                        "source_node_id": detail.run.source_agent_node_id,
                        "created_at": detail.run.created_at,
                        "updated_at": detail.run.updated_at,
                        "review_round_limit": detail.review_round_limit,
                        "steps": detail.steps.iter().map(|step| json!({
                            "step": step.node_id,
                            "agent_node_id": step.agent_node_id,
                            "status": step.status,
                            "attempt": step.attempt,
                            "outcome": step.outcome,
                            "error": step.error_message.as_deref().map(SecretScrubber::scrub),
                        })).collect::<Vec<_>>(),
                    })
                })
                .collect();
            json!({
                "circuit_id": entry.circuit.id,
                "name": entry.circuit.name,
                "description": entry.circuit.description,
                "enabled": entry.circuit.enabled,
                "is_preset": entry.circuit.is_preset,
                "runs": runs,
            })
        })
        .collect();
    let queue: Vec<_> = probe
        .queue
        .iter()
        .map(|entry| {
            json!({
                "run_id": entry.run.id,
                "circuit": entry.circuit_name,
                "position": entry.queue_rank,
                "trigger": entry.run.trigger_identity,
                "waiting_for": probe.queue_waits.get(&entry.run.id.to_string()),
            })
        })
        .collect();
    Ok(json!({ "mesh_id": mesh_id, "circuits": circuits, "queue": queue }))
}

pub(crate) fn overlap(mesh_id: i64) -> Result<Value, String> {
    mesh(mesh_id)?;
    crate::services::mesh_overlap::report_for_mesh(mesh_id).map(|report| json!(report))
}

pub(crate) fn without_history(value: Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields
                .into_iter()
                .filter(|(name, _)| name != "history")
                .map(|(name, value)| (name, without_history(value)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(without_history).collect()),
        other => other,
    }
}

fn provider_limits(meters: Value) -> Value {
    let mut meters = without_history(meters);
    for meter in meters.as_array_mut().into_iter().flatten() {
        if let Some(login) = meter.get_mut("login").and_then(Value::as_object_mut) {
            login.remove("email");
        }
    }
    json!({ "providers": meters })
}

pub(crate) async fn usage_limits(app: &tauri::AppHandle) -> Result<Value, String> {
    use tauri::Manager;
    let meters = crate::commands::usage::get_provider_meters(
        false,
        app.state::<crate::services::usage::last_known::UsageLastKnownCache>(),
    )
    .await?;
    Ok(provider_limits(json!(meters)))
}

pub(crate) fn machine_load() -> Value {
    without_history(json!(crate::services::machine_load::snapshot(
        LOAD_WINDOW_SECS
    )))
}

#[cfg(test)]
#[path = "reads_tests.rs"]
mod tests;
