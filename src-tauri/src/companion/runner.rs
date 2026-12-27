//! Capability-driven background inference and Buildmesh tool dispatch.
use super::{
    actions::ToolOutcome,
    dialogue::Dialogue,
    opening,
    reply::{self, Call, Reply},
    shelf::{self, Shelf},
    tools, CompanionFocus, CompanionState, CompanionTask,
};
use crate::{
    agent::background::{BackgroundLaunch, BackgroundProcessGuard, MAX_RAW_OUTPUT},
    blocking::run_blocking,
    coordinator::reads::clip,
    token_experiments::Experiment,
};
use serde_json::{json, Value};
use std::{future::Future, process::Stdio, sync::Arc, time::Duration};
use tauri::AppHandle;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    sync::watch,
};

const MAX_STEPS: usize = 40;
const MAX_CORRECTIONS: usize = 3;
const STEPS_WARNING: usize = 3;
const MALFORMED_REPLY_BYTES: usize = 4_000;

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

pub(super) const MAX_ANSWER: usize = 262_144;

async fn bounded_read(reader: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| e.to_string())?;
    if bytes.len() > limit {
        return Err(format!("Companion CLI output exceeded {limit} bytes"));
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
        let (_, stdout, _stderr, status) = tokio::try_join!(
            write,
            bounded_read(stdout, MAX_RAW_OUTPUT),
            bounded_read(stderr, MAX_ANSWER),
            async { child.wait().await.map_err(|e| e.to_string()) }
        )?;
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
        launch.final_output_bounded("companion", stdout, &result, MAX_ANSWER)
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

const MAX_PROMPT_BYTES: usize = 512_000;

pub(super) fn prompt_budget(launch: &BackgroundLaunch) -> usize {
    launch
        .max_prompt_bytes()
        .map_or(MAX_PROMPT_BYTES, |limit| limit.min(MAX_PROMPT_BYTES))
}

const DROPPED_RESULT: &str =
    "Result removed to fit the input limit; call the tool again if you need it.";

const FORGOTTEN_LOOKUP: &str = "(earlier lookup)";
const FORGOTTEN_RESULT: &str = "(removed)";

fn forget_lookup(history: &mut [Value]) -> bool {
    let oldest = history.windows(2).position(|pair| {
        pair[1]["content"] == DROPPED_RESULT
            && pair[0]["content"]
                .as_str()
                .is_some_and(|raw| match reply::parse(raw) {
                    Ok(Reply::One(call)) => call.tool.is_lookup(),
                    Ok(Reply::Many(_)) | Err(_) => true,
                    Ok(Reply::Final(_)) => false,
                })
    });
    if let Some(oldest) = oldest {
        history[oldest]["content"] = json!(FORGOTTEN_LOOKUP);
        history[oldest + 1]["content"] = json!(FORGOTTEN_RESULT);
    }
    oldest.is_some()
}

pub(super) fn record_step(history: &mut Vec<Value>, raw: String, result: Value, budget: usize) {
    let result = shelf::cut(&result, budget / 4).unwrap_or(result);
    history.push(json!({"role":"assistant", "content":raw}));
    history.push(json!({"role":"tool", "content":result}));
}

pub(super) const ROLE: &str = "You are Buildmesh Companion, a single-intent fleet coordinator.";

fn preamble(limit: u32) -> String {
    format!(
        "{ROLE} Spawn budget for this task: {limit}.\n{}\nConversation JSON:\n",
        tools::CATALOG
    )
}

pub(super) fn render_prompt(
    limit: u32,
    history: &mut [Value],
    budget: usize,
) -> Result<String, String> {
    render_after(&preamble(limit), history, budget)
}

pub(super) fn render_after(
    preamble: &str,
    history: &mut [Value],
    budget: usize,
) -> Result<String, String> {
    let latest_result = history.iter().rposition(|entry| entry["role"] == "tool");
    loop {
        let prompt = format!(
            "{preamble}{}",
            serde_json::to_string(&history).map_err(|e| e.to_string())?
        );
        if prompt.len() <= budget {
            return Ok(prompt);
        }
        let oldest = history.iter().enumerate().position(|(index, entry)| {
            entry["role"] == "tool"
                && Some(index) != latest_result
                && entry["content"] != DROPPED_RESULT
                && entry["content"] != FORGOTTEN_RESULT
        });
        if let Some(oldest) = oldest {
            history[oldest]["content"] = json!(DROPPED_RESULT);
            continue;
        }
        let overflow = prompt.len() - budget;
        let latest_left = latest_result.map_or(0, |latest| {
            shelf::shown_bytes(&history[latest]["content"]).saturating_sub(overflow + 256)
        });
        if latest_left < budget / 8 && forget_lookup(history) {
            continue;
        }
        let shorter = latest_result.and_then(|latest| {
            let content = &history[latest]["content"];
            let cap = shelf::shown_bytes(content).checked_sub(overflow + 256)?;
            shelf::cut(content, cap).map(|cut| (latest, cut))
        });
        let Some((latest, cut)) = shorter else {
            return Err("Task context limit reached; narrow the request".into());
        };
        history[latest]["content"] = cut;
    }
}

fn spoken(name: &str) -> String {
    name.replace('_', " ")
}

fn unreadable(problem: &str) -> Value {
    json!({
        "status": "invalid",
        "error": problem,
        "note": "Nothing ran. Send the corrected JSON object.",
    })
}

pub(super) trait Host {
    fn cancelled(&self) -> bool;
    fn say(&self, step: String);
    fn ask(
        &mut self,
        history: &mut [Value],
        index: usize,
    ) -> impl Future<Output = Result<String, String>> + Send;
    fn act(&mut self, tool: tools::Tool, index: usize) -> impl Future<Output = ToolOutcome> + Send;
    fn look_up(
        &self,
        calls: Vec<Call>,
        index: usize,
    ) -> impl Future<Output = Vec<(String, ToolOutcome)>> + Send;
}

fn settled(outcome: ToolOutcome) -> (&'static str, Value) {
    let (verb, result) = tool_result(outcome);
    if Experiment::CompanionCompactResults.enabled() {
        return (verb, super::compact::compact(result));
    }
    (verb, result)
}

pub(super) async fn converse<H: Host>(
    host: &mut H,
    mut history: Vec<Value>,
    budget: usize,
) -> Result<String, String> {
    let cap = budget / 4;
    let mut shelf = Shelf::default();
    let mut corrections = 0;
    for index in 0..MAX_STEPS {
        if host.cancelled() {
            return Err("Task cancelled".into());
        }
        let raw = host.ask(&mut history, index).await?;
        let reply = match reply::parse(&raw) {
            Ok(reply) => reply,
            Err(problem) => {
                corrections += 1;
                if corrections > MAX_CORRECTIONS {
                    if !raw.trim().is_empty() && !raw.contains('{') {
                        return Ok(raw);
                    }
                    return Err(format!(
                        "Companion returned an invalid tool response {corrections} times in a row. {problem}"
                    ));
                }
                host.say("Correcting an unreadable reply".into());
                let raw = clip(&raw, MALFORMED_REPLY_BYTES).unwrap_or(raw);
                record_step(&mut history, raw, unreadable(&problem), budget);
                warn_of_limit(&mut history, index);
                continue;
            }
        };
        corrections = 0;
        let result = match reply {
            Reply::Final(response) => return Ok(response),
            Reply::One(Call {
                tool: tools::Tool::ReadResult { result, offset },
                ..
            }) => {
                host.say("Reading more of a result".into());
                shelf
                    .page(result, offset, cap)
                    .unwrap_or_else(|error| tool_result(ToolOutcome::Failed(error)).1)
            }
            Reply::One(Call { name, tool }) => {
                host.say(format!("Running {}", spoken(&name)));
                let (verb, result) = settled(host.act(tool, index).await);
                host.say(format!("{verb} {}", spoken(&name)));
                shelf.fit(result, cap)
            }
            Reply::Many(calls) => {
                let names: Vec<_> = calls.iter().map(|call| spoken(&call.name)).collect();
                host.say(format!("Running {}", names.join(", ")));
                let mut failed = 0;
                let results: Vec<_> = host
                    .look_up(calls, index)
                    .await
                    .into_iter()
                    .map(|(name, outcome)| {
                        let (verb, result) = settled(outcome);
                        failed += usize::from(verb == "Failed");
                        (name, result)
                    })
                    .collect();
                host.say(match failed {
                    0 => format!("Completed {} lookups", results.len()),
                    _ => format!("Completed {} lookups, {failed} failed", results.len()),
                });
                shelf.fit_all(results, cap)
            }
        };
        record_step(&mut history, raw, result, budget);
        warn_of_limit(&mut history, index);
    }
    Err(format!(
        "Companion reached its {MAX_STEPS}-step limit; completed actions are shown above"
    ))
}

struct TaskHost<'a> {
    app: &'a AppHandle,
    state: &'a CompanionState,
    task: &'a CompanionTask,
    cancel: watch::Receiver<bool>,
    limit: u32,
    budget: usize,
    dialogue: Dialogue,
    spawns: tools::SpawnLedger,
}

impl TaskHost<'_> {
    fn context(&self, index: usize) -> tools::ToolContext<'_> {
        tools::ToolContext {
            app: self.app,
            state: self.state,
            id: &self.task.id,
            limit: self.limit,
            mesh_id: self.task.mesh_id,
            cancel: &self.cancel,
            index,
            budget: self.budget,
        }
    }
}

impl Host for TaskHost<'_> {
    fn cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    fn say(&self, step: String) {
        self.state
            .update(self.app, &self.task.id, "companion://step", |t| {
                t.steps.push(step)
            });
    }

    async fn ask(&mut self, history: &mut [Value], index: usize) -> Result<String, String> {
        self.dialogue.step(history, index, &mut self.cancel).await
    }

    async fn act(&mut self, tool: tools::Tool, index: usize) -> ToolOutcome {
        let mut spawns = std::mem::take(&mut self.spawns);
        let outcome = tools::execute(self.context(index), tool, &mut spawns).await;
        self.spawns = spawns;
        outcome
    }

    async fn look_up(&self, calls: Vec<Call>, index: usize) -> Vec<(String, ToolOutcome)> {
        futures_util::future::join_all(calls.into_iter().map(|call| async move {
            let outcome = tools::look_up(self.context(index), call.tool).await;
            (call.name, outcome)
        }))
        .await
    }
}

pub async fn run(
    app: &AppHandle,
    state: &CompanionState,
    task: &CompanionTask,
    context: Option<String>,
    focus: Option<CompanionFocus>,
    cancel: watch::Receiver<bool>,
) -> Result<String, String> {
    let (launch, directory, limit) = run_blocking("companion_prepare", prepare).await?;
    let focused = match focus {
        Some(focus) => run_blocking("companion_focus", move || Ok(opening::focused(focus))).await?,
        None => None,
    };
    let budget = prompt_budget(&launch);
    let dialogue = Dialogue::new(
        Arc::new(launch),
        Arc::new(directory),
        limit,
        Experiment::CompanionSystemPrompt.enabled(),
    );
    let mut host = TaskHost {
        app,
        state,
        task,
        cancel,
        limit,
        budget,
        dialogue,
        spawns: Default::default(),
    };
    let history = opening::history(task, context, &state.earlier(&task.id), focused);
    converse(&mut host, history, budget).await
}

fn warn_of_limit(history: &mut [Value], index: usize) {
    let left = MAX_STEPS - index - 1;
    if left <= STEPS_WARNING {
        if let Some(entry) = history.last_mut() {
            entry["steps_left"] = json!(left);
        }
    }
}

#[cfg(test)]
#[path = "runner_tests.rs"]
mod tests;
