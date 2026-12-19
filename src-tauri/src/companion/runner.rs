//! Capability-driven background inference and Buildmesh tool dispatch.
use super::{actions::ToolOutcome, tools, CompanionState, CompanionTask};
use crate::{
    agent::background::{BackgroundLaunch, BackgroundProcessGuard},
    blocking::run_blocking,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{process::Stdio, sync::Arc, time::Duration};
use tauri::AppHandle;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    sync::watch,
};

#[derive(Deserialize)]
#[serde(untagged)]
enum Reply {
    Tool(tools::Tool),
    Final(FinalReply),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FinalReply {
    response: String,
}

pub(super) fn resolve_launch(
    prefs: &crate::preferences::AppPreferences,
) -> Result<BackgroundLaunch, String> {
    let selection = prefs
        .companion
        .launch_configuration
        .as_deref()
        .or(prefs.default_provider.as_deref())
        .unwrap_or("claude");
    let plan =
        crate::preferences::launch_configurations::resolve(prefs, selection, &Default::default())?;
    crate::agent::background::resolve_plan(plan, prefs)
}

fn prepare() -> Result<(BackgroundLaunch, tempfile::TempDir, u32), String> {
    let prefs = crate::preferences::load()?;
    let launch = resolve_launch(&prefs)?;
    let directory = tempfile::tempdir().map_err(|e| e.to_string())?;
    Ok((launch, directory, prefs.companion.spawn_limit.clamp(1, 10)))
}

async fn bounded_read(reader: impl AsyncRead + Unpin) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .take(262_145)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| e.to_string())?;
    if bytes.len() > 262_144 {
        return Err("Companion CLI output exceeded 256 KiB".into());
    }
    Ok(bytes)
}

async fn inference(
    command: std::process::Command,
    input: &str,
    cancel: &mut watch::Receiver<bool>,
) -> Result<String, String> {
    if *cancel.borrow() {
        return Err("Task cancelled".into());
    }
    let mut command: tokio::process::Command = command.into();
    command.kill_on_drop(true);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.as_std_mut().process_group(0);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot start Companion CLI: {e}"))?;
    let guard = child.id().map(BackgroundProcessGuard::new);
    let mut stdin = child.stdin.take().ok_or("CLI stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("CLI stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("CLI stderr unavailable")?;
    let operation = async {
        let write = async {
            stdin
                .write_all(input.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            stdin.shutdown().await.map_err(|e| e.to_string())?;
            drop(stdin);
            Ok::<(), String>(())
        };
        let (_, stdout, _stderr, status) =
            tokio::try_join!(write, bounded_read(stdout), bounded_read(stderr), async {
                child.wait().await.map_err(|e| e.to_string())
            })?;
        if !status.success() {
            return Err(format!(
                "Companion CLI exited with {status}; check the selected harness login and configuration"
            ));
        }
        String::from_utf8(stdout).map_err(|_| "CLI output was not UTF-8".into())
    };
    let result = tokio::select! {
        _ = cancel.changed() => Err("Task cancelled".into()),
        result = tokio::time::timeout(Duration::from_secs(180), operation) => result.map_err(|_| "Companion CLI timed out after 180 seconds")?,
    };
    drop(guard);
    result
}

pub(super) async fn infer(
    launch: Arc<BackgroundLaunch>,
    directory: Arc<tempfile::TempDir>,
    index: usize,
    prompt: String,
    cancel: &mut watch::Receiver<bool>,
) -> Result<String, String> {
    let result = directory.path().join(format!("result-{index}.txt"));
    let command = {
        let launch = launch.clone();
        let directory = directory.clone();
        let result = result.clone();
        let prompt = prompt.clone();
        run_blocking("companion_command", move || {
            launch.command(directory.path(), &result, &prompt)
        })
        .await?
    };
    let input = launch.stdin_prompt(&prompt);
    let stdout = inference(command, input.as_ref(), cancel).await?;
    run_blocking("companion_output", move || {
        launch.final_output_bounded(stdout, &result, 262_144)
    })
    .await
}

pub(super) fn tool_result(outcome: ToolOutcome) -> (&'static str, Value) {
    match outcome {
        ToolOutcome::Done(value) => ("Completed", value),
        ToolOutcome::Declined(reason) => (
            "Cancelled",
            json!({"status":"cancelled","reason":reason,"note":"Nothing was changed."}),
        ),
        ToolOutcome::Failed(error) => ("Failed", json!({"status":"failed","error":error})),
    }
}

pub(super) fn room_brief(mesh: i64) -> String {
    format!(
        "This conversation belongs to Mesh {mesh}. All tools are scoped to that Mesh. \
You are the engineering manager for this Mesh's Agent Nodes and you report to the user, who directs the Mesh through this Channel. \
The room's recent messages follow as context, so treat the request as a follow-up to them. \
Lead with the answer in one or two sentences, then the supporting detail as a short Markdown list. \
For progress questions, call get_room_report first and quote its node statuses and its pull request and Circuit Run counts as they are, then say what needs the user's decision. \
A closed pull request merged only when it carries merged_at. \
Link every pull request and issue with its full URL, name nodes as [name](buildmesh://node/ID), and state counts you verified instead of estimates. \
You act for the user through the action tools: file or comment on an issue, message one or several nodes, start a Worktree Node from an issue or a prompt, or start a Circuit Run. \
When the user asks for one of these, call the tool with the full draft instead of describing what you would do; the user sees the draft and confirms or cancels it in the Channel. \
When you notice a recurring problem nobody asked you to act on, say so and offer to file the issue. \
Report an action as done only when its result says succeeded, and say plainly when it was cancelled, failed or only partly done."
    )
}

pub(super) fn relay_brief() -> String {
    "This conversation is Relay, the user's overview of every Mesh. Your tools reach all Meshes. \
The first tool result is a compact baseline computed by Buildmesh: the Fleet Rollup (needs_you, stalled, active and idle Meshes), the recent promoted milestones and a digest for each active Mesh. \
Answer from that baseline when it is enough. When the request names specific Meshes or nodes, zoom in with list_nodes, inspect_node, list_github_issues, list_github_prs, get_circuit_summary or get_room_report for those targets only; never walk every Mesh. \
Lead with the answer in one or two sentences, then the supporting detail as a short Markdown list grouped by Mesh. \
Name every node as mesh / [name](buildmesh://node/ID), link pull requests and issues with their full URL, and state counts you verified instead of estimates. \
You act for the user through the action tools. message_nodes, terminate_nodes and bulk_reconfigure_reviewers may name nodes from several Meshes in one call. Issue, spawn and Circuit Run tools act on one Mesh per call, so make one call per Mesh. \
The user sees each draft as a card in Relay and confirms or cancels it there. \
Report an action as done only when its result says succeeded, and name each target that was skipped or failed when it is partial."
        .to_string()
}

const MAX_PROMPT_BYTES: usize = 512_000;

pub(super) fn prompt_budget(launch: &BackgroundLaunch) -> usize {
    launch
        .max_prompt_bytes()
        .map_or(MAX_PROMPT_BYTES, |limit| limit.min(MAX_PROMPT_BYTES))
}

const DROPPED_RESULT: &str =
    "Earlier tool result removed to fit the harness input limit; call the tool again if you still need it.";

const CUT_NOTE: &str =
    "Result cut to fit the harness input limit; narrow the query (mesh_id, status, limit or one node) to see the rest.";

fn result_text(result: &Value) -> (String, usize) {
    match (result["truncated"].as_bool(), result["partial"].as_str()) {
        (Some(true), Some(partial)) => (
            partial.to_owned(),
            result["total_bytes"].as_u64().unwrap_or_default() as usize,
        ),
        _ => {
            let text = match result {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            let total = text.len();
            (text, total)
        }
    }
}

fn cut_result(result: &Value, cap: usize) -> Option<Value> {
    let (text, total) = result_text(result);
    if text.len() <= cap {
        return None;
    }
    let mut end = cap;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    Some(json!({
        "truncated": true,
        "total_bytes": total,
        "note": CUT_NOTE,
        "partial": &text[..end],
    }))
}

pub(super) fn record_step(history: &mut Vec<Value>, raw: String, result: Value, budget: usize) {
    let result = cut_result(&result, budget / 4).unwrap_or(result);
    history.push(json!({"role":"assistant", "content":raw}));
    history.push(json!({"role":"tool", "content":result}));
}

pub(super) fn render_prompt(
    limit: u32,
    history: &mut [Value],
    budget: usize,
) -> Result<String, String> {
    let latest_result = history.iter().rposition(|entry| entry["role"] == "tool");
    loop {
        let prompt = format!("You are Buildmesh Companion, a single-intent fleet coordinator. Spawn budget for this task: {limit}.\n{}\nConversation JSON:\n{}", tools::CATALOG, serde_json::to_string(&history).map_err(|e| e.to_string())?);
        if prompt.len() <= budget {
            return Ok(prompt);
        }
        let oldest = history.iter().enumerate().position(|(index, entry)| {
            entry["role"] == "tool"
                && Some(index) != latest_result
                && entry["content"] != DROPPED_RESULT
        });
        if let Some(oldest) = oldest {
            history[oldest]["content"] = json!(DROPPED_RESULT);
            continue;
        }
        let overflow = prompt.len() - budget;
        let shorter = latest_result.and_then(|latest| {
            let content = &history[latest]["content"];
            let cap = result_text(content).0.len().checked_sub(overflow + 256)?;
            cut_result(content, cap).map(|cut| (latest, cut))
        });
        let Some((latest, cut)) = shorter else {
            return Err("Task context limit reached; narrow the request".into());
        };
        history[latest]["content"] = cut;
    }
}

pub async fn run(
    app: &AppHandle,
    state: &CompanionState,
    task: &CompanionTask,
    room_context: Option<String>,
    mut cancel: watch::Receiver<bool>,
) -> Result<String, String> {
    let (launch, directory, limit) = run_blocking("companion_prepare", prepare).await?;
    let launch = Arc::new(launch);
    let directory = Arc::new(directory);
    let mut history = vec![json!({"role":"user", "content":task.prompt})];
    let brief = match task.mesh_id {
        Some(mesh) => Some(room_brief(mesh)),
        None => task.relay.then(relay_brief),
    };
    if let Some(brief) = brief {
        if let Some(context) = room_context {
            history.insert(0, json!({"role":"tool","content":context}));
        }
        history.insert(0, json!({"role":"system", "content":brief}));
    }
    let budget = prompt_budget(&launch);
    let mut spawns = tools::SpawnLedger::default();
    for index in 0..24 {
        if *cancel.borrow() {
            return Err("Task cancelled".into());
        }
        let prompt = render_prompt(limit, &mut history, budget)?;
        let raw = infer(
            launch.clone(),
            directory.clone(),
            index,
            prompt,
            &mut cancel,
        )
        .await?;
        let reply: Reply = serde_json::from_str(raw.trim())
            .map_err(|_| "Companion returned an invalid tool response; please retry")?;
        match reply {
            Reply::Final(reply) => {
                if reply.response.trim().is_empty() {
                    return Err("Companion returned an empty answer".into());
                }
                return Ok(reply.response);
            }
            Reply::Tool(tool) => {
                let name = serde_json::from_str::<serde_json::Value>(&raw)
                    .ok()
                    .and_then(|v| v["tool"].as_str().map(str::to_owned))
                    .unwrap_or_default();
                state.update(app, &task.id, "companion://step", |t| {
                    t.steps.push(format!("Running {}", name.replace('_', " ")))
                });
                let outcome = tools::execute(
                    tools::ToolContext {
                        app,
                        state,
                        id: &task.id,
                        limit,
                        mesh_id: task.mesh_id,
                        cancel: &cancel,
                        index,
                    },
                    tool,
                    &mut spawns,
                )
                .await;
                let (verb, result) = tool_result(outcome);
                state.update(app, &task.id, "companion://step", |t| {
                    t.steps.push(format!("{verb} {}", name.replace('_', " ")))
                });
                record_step(&mut history, raw, result, budget);
            }
        }
    }
    Err("Companion reached its 24-step limit; completed actions are shown above".into())
}
