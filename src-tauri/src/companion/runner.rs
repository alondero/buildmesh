//! Capability-driven background inference and Buildmesh tool dispatch.
use super::{tools, CompanionState, CompanionTask};
use crate::{
    agent::background::{BackgroundLaunch, BackgroundProcessGuard},
    blocking::run_blocking,
};
use serde::Deserialize;
use serde_json::json;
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

pub(super) fn room_brief(mesh: i64) -> String {
    format!(
        "This conversation belongs to Mesh {mesh}. All tools are scoped to that Mesh. \
You are the engineering manager for this Mesh's Agent Nodes and you report to the user, who directs the Mesh through this chat. \
The room's recent messages follow as context, so treat the request as a follow-up to them. \
Lead with the answer in one or two sentences, then the supporting detail as a short Markdown list. \
For progress questions, check node health, open and recently merged pull requests and Circuit Runs before answering, and say what needs the user's decision. \
A closed pull request merged only when it carries merged_at. \
Link every pull request and issue with its full URL, name nodes as [name](buildmesh://node/ID), and state counts you verified instead of estimates. \
When you notice a recurring problem, say so and propose the issue you would file; do not claim to have filed it."
    )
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
    if let Some(mesh) = task.mesh_id {
        if let Some(context) = room_context {
            history.insert(0, json!({"role":"tool","content":context}));
        }
        history.insert(0, json!({"role":"system", "content":room_brief(mesh)}));
    }
    let mut used = 0;
    for index in 0..24 {
        if *cancel.borrow() {
            return Err("Task cancelled".into());
        }
        let prompt = format!("You are Buildmesh Companion, a single-intent fleet coordinator. Spawn budget for this task: {limit}.\n{}\nConversation JSON:\n{}", tools::CATALOG, serde_json::to_string(&history).map_err(|e| e.to_string())?);
        if prompt.len() > 512_000 {
            return Err("Task context limit reached; narrow the request".into());
        }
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
                let result = tools::execute(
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
                    &mut used,
                )
                .await;
                state.update(app, &task.id, "companion://step", |t| {
                    t.steps.push(format!(
                        "{} {}",
                        if result.is_ok() {
                            "Completed"
                        } else {
                            "Failed"
                        },
                        name.replace('_', " ")
                    ))
                });
                history.push(json!({"role":"assistant", "content":raw}));
                history.push(json!({"role":"tool", "content": match result { Ok(value) => value, Err(error) => json!({"error":error}) }}));
            }
        }
    }
    Err("Companion reached its 24-step limit; completed actions are shown above".into())
}
