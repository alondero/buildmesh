use crate::agent::attention_hooks::{
    provision_attention_hooks, EventMerge, EventRule, HandlerShape, HookFormat,
    HookProvisioningSpec, JsonHookShape, Ownership,
};
use crate::agent::capabilities::{
    EffortControlKind, PermissionModeOption, PERMISSION_MODE_UNATTENDED,
};
use crate::agent::provider::{
    AgentProvider, LaunchRuntime, Platform, SpawnRecipe, UiMeta, WindowsShell,
};
use crate::circuit::strategy::{
    FinalReportSource, HookPush, NativeHook, ObservationStrategy, OwnedWorkCoverage, PullSource,
    PushSource, ReconciliationPolicy, StrategyNotes, TurnIdentity,
};
use crate::env::ResolvedPath;
use crate::models::EnvType;
use std::path::Path;

pub struct AgyAdapter;
pub static AGY: AgyAdapter = AgyAdapter;

impl crate::agent::provider::PromptAcceptanceReceipt
    for crate::services::agy_session::PromptReceipt
{
    fn accepted(&self) -> bool {
        crate::services::agy_session::PromptReceipt::accepted(self)
    }
    fn authoritative(&self) -> bool {
        crate::services::agy_session::PromptReceipt::authoritative(self)
    }
}

const AGY_EFFORT_LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const AGY_MAX_PROMPT_BYTES: u32 = 180_000;

fn split_effort_qualified_model(model: &str) -> Option<(&str, &'static str)> {
    AGY_EFFORT_LEVELS.iter().rev().find_map(|level| {
        model
            .strip_suffix(&format!("-{level}"))
            .map(|base| (base, *level))
    })
}

/// The callback command Antigravity (agy) lifecycle hooks run. AGY pipes
/// the hook's stdin JSON — `{conversationId, transcriptPath, fullyIdle,
/// terminationReason, …}` on `Stop` (issue #1285) — into the command;
/// `--data-binary @-` forwards it as the POST body so the attention route
/// can classify the event. The port/session env vars are set per-agent
/// in `spawn_environment` and inherited by the hook process. AGY supplies
/// the platform shell, so this function returns a bare shell command
/// rather than adding a second `cmd.exe /c` or `sh -c` wrapper.
fn hook_command(platform: Platform) -> String {
    if platform == Platform::Windows {
        if let Some(command) = crate::env::windows_attention_command(None) {
            return format!("{command} & echo {{}}");
        }
    }
    let command = match platform {
        // AGY (Go) passes this to `cmd.exe /c` as one MSVC-quoted argument,
        // so every embedded `"` reaches cmd as `\"`: keep the Windows form
        // free of double quotes. `{}` is the empty hook result; a quoted
        // decision object would be echoed with its backslashes and rejected.
        Platform::Windows => {
            "curl.exe -sf --connect-timeout 1 --max-time 2 -X POST -H Content-Type:application/json --data-binary @- http://localhost:%BUILDMESH_PORT%/api/attention/%BUILDMESH_SESSION_ID% >nul 2>nul & echo {}"
                .to_string()
        }
        _ => {
            "$(command -v curl.exe || command -v curl) -sf --connect-timeout 1 --max-time 2 -X POST -H 'Content-Type: application/json' --data-binary @- http://localhost:$BUILDMESH_PORT/api/attention/$BUILDMESH_SESSION_ID >/dev/null 2>/dev/null; printf '%s\\n' '{\"decision\":\"allow\"}'"
                .to_string()
        }
    };
    if cfg!(windows) {
        command
    } else {
        command.replace(
            "$(command -v curl.exe || command -v curl)",
            crate::env::unix_attention_curl(),
        )
    }
}

/// AGY's question tool. Its dialog blocks the turn without any Stop.
const QUESTION_TOOL: &str = "ask_question";

/// The callback for one of the question tool's hooks. The payload names no
/// event, so the URL does. A pre-tool hook is a gate whose answer is
/// required: AGY 1.3.5 refused the question when it answered `{}`, so it must
/// print `{"decision":"allow"}` — which Windows cannot write literally, since
/// AGY hands cmd every `"` as `\"`, so PowerShell builds the quotes from
/// `[char]34`. `None` on a WSL host, whose PowerShell callback has not been
/// validated as a gate.
fn question_hook_command(platform: Platform, event: &str) -> Option<String> {
    let pre = event == "PreToolUse";
    if platform == Platform::Windows {
        if crate::env::windows_attention_command(None).is_some() {
            return None;
        }
        let output = if pre {
            "powershell -NoProfile -NonInteractive -Command Write-Output ('{{{0}decision{0}:{0}allow{0}}}' -f [char]34)"
        } else {
            "echo {}"
        };
        return Some(format!(
            "curl.exe -sf --connect-timeout 1 --max-time 2 -X POST -H Content-Type:application/json --data-binary @- http://localhost:%BUILDMESH_PORT%/api/attention/%BUILDMESH_SESSION_ID%?event={event} >nul 2>nul & {output}"
        ));
    }
    let output = if pre { r#"{"decision":"allow"}"# } else { "{}" };
    Some(format!(
        "{} -sf --connect-timeout 1 --max-time 2 -X POST -H 'Content-Type: application/json' --data-binary @- \"http://localhost:$BUILDMESH_PORT/api/attention/$BUILDMESH_SESSION_ID?event={event}\" >/dev/null 2>/dev/null; printf '%s\\n' '{output}'",
        if cfg!(windows) {
            "$(command -v curl.exe || command -v curl)"
        } else {
            crate::env::unix_attention_curl()
        }
    ))
}

/// AGY's hook file, declared once as provisioning data. `Stop` uses the
/// simple `[{type, command}]` form; tool hooks use matcher groups scoped to
/// the question tool, whose required pre-tool decision must never gate any
/// other tool (`ask_question` is the matcher).
const AGY_HOOKS: HookProvisioningSpec<'static> = HookProvisioningSpec {
    harness: "agy",
    file: "hooks.json",
    label: "agy hooks.json",
    command: "",
    event_commands: &[],
    format: HookFormat::Json(JsonHookShape {
        // Buildmesh owns this namespace outright, so a re-provision replaces
        // it instead of merging event by event (the pre-#2525 behaviour).
        root_key: Some("buildmesh-attention"),
        replace_root: true,
        required_root: &[],
        handler: HandlerShape::TypedCommand,
        // A replace-root namespace never consults ownership: Buildmesh owns
        // the whole key, so every re-provision rewrites its exact content.
        ownership: Ownership {
            fields: &[],
            anchors: &[],
        },
        events: &[
            EventRule {
                name: "Stop",
                optional: false,
                merge: EventMerge::Flat,
            },
            EventRule {
                name: "PreToolUse",
                optional: true,
                merge: EventMerge::MatcherGroup {
                    matcher: Some(QUESTION_TOOL),
                },
            },
            EventRule {
                name: "PostToolUse",
                optional: true,
                merge: EventMerge::MatcherGroup {
                    matcher: Some(QUESTION_TOOL),
                },
            },
        ],
    }),
};

/// Ensure `<project>/.agents/hooks.json` carries the attention webhooks
/// under the `buildmesh-attention` namespace. Idempotent, and preserves any
/// unrelated top-level keys the user added.
///
/// The `question` pair is absent on hosts whose PowerShell callback has not
/// been validated as a pre-tool gate; optional events are provisioned only
/// when an override names them.
fn ensure_hooks_json(
    path: &Path,
    command: &str,
    question: Option<(&str, &str)>,
    project_root: Option<&Path>,
) -> Result<(), String> {
    let target_dir = path
        .parent()
        .ok_or_else(|| "agy hooks.json has no parent directory".to_string())?;
    let overrides: Vec<(&'static str, &str)> = match question {
        Some((pre, post)) => vec![("PreToolUse", pre), ("PostToolUse", post)],
        None => Vec::new(),
    };
    let spec = HookProvisioningSpec {
        command,
        event_commands: &overrides,
        ..AGY_HOOKS
    };
    provision_attention_hooks(&spec, target_dir, project_root)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Antigravity (`agy`) `Stop` receipts (issue #1901).
///
/// Validated against agy 1.2.11 on Windows interactive sessions (`-p`
/// print mode emits no `Stop` hook, so hook evidence covers only
/// Buildmesh-launched PTY sessions): the provisioned `.agents/hooks.json`
/// `Stop` hook pipes `{conversationId, executionNum, fullyIdle,
/// terminationReason, error, workspacePaths, transcriptPath,
/// artifactDirectoryPath, modelName}` (1.2.x also sends
/// `hookEventName: "Stop"`) to the attention route. What the shape
/// provably lacks decides the adapter:
/// - No per-turn token (`executionNum` is an opaque 0-based step counter,
///   not identity) → `turn_id` stays `None`; receipts are session-fenced
///   but never turn-fenced, hence never authoritative. The counter is still
///   retained as `execution_num` so consecutive turns hash to distinct
///   receipt source ids instead of colliding in history deduplication.
/// - No child/background registry → `active_work` stays `None`; every
///   `Stop` carries `OwnershipUnavailable` so a settled foreground turn
///   can never verify owned work.
/// - No inline report text → `final_report` stays `None`.
/// - Subagent `Stop`s carry their own `conversationId`, so they fence as
///   a different session downstream and can never complete the parent.
///
/// Only `Stop` is accepted; under `--dangerously-skip-permissions` AGY
/// installs no `PreToolUse` gate, so no other event is validated.
fn parse_circuit_hook(value: &serde_json::Value) -> Option<NativeHook> {
    let named = value
        .get("hook_event_name")
        .or_else(|| value.get("hookEventName"))
        .or_else(|| value.get("hookName"))
        .and_then(|name| name.as_str());
    // Canonicalize through the same UUID gate the attention route uses
    // before writing `cli_session_id`: downstream identity comparison is
    // exact, so an uppercase or mixed-case `conversationId` must fence as
    // the same session (issue #1901 review). A non-UUID value is malformed.
    let conversation: Option<String> = value
        .get("conversationId")
        .or_else(|| value.get("conversation_id"))
        .and_then(|id| id.as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .and_then(|id| crate::http::request::parse_session_id_for_provider("agy", id));
    // AGY always ships its conversation id on `Stop`; a `Stop` without one
    // is malformed, never turn evidence for whichever node it reached.
    let conversation = conversation?;
    let event = match named {
        Some(name) if name.eq_ignore_ascii_case("stop") => "Stop",
        Some(_) => return None,
        None => {
            // Shape-keyed `Stop`: pre-`hookEventName` payloads carry no
            // event key, so require the AGY `Stop` markers alongside the
            // conversation id rather than treating any JSON as a turn end.
            let marked = [
                "fullyIdle",
                "fully_idle",
                "terminationReason",
                "termination_reason",
                "transcriptPath",
                "transcript_path",
                "executionNum",
                "execution_num",
            ]
            .iter()
            .any(|key| value.get(key).is_some());
            if marked {
                "Stop"
            } else {
                return None;
            }
        }
    };
    let background_busy = value
        .get("fullyIdle")
        .or_else(|| value.get("fully_idle"))
        .and_then(|idle| idle.as_bool())
        == Some(false);
    let execution_num = value
        .get("executionNum")
        .or_else(|| value.get("execution_num"))
        .and_then(|num| num.as_i64());
    let termination_reason = value
        .get("terminationReason")
        .or_else(|| value.get("termination_reason"))
        .and_then(|reason| reason.as_str())
        .filter(|reason| !reason.trim().is_empty())
        .map(str::to_owned);
    Some(NativeHook {
        session_id: Some(conversation),
        turn_id: None,
        event: event.into(),
        child_id: None,
        active_work: None,
        final_report: None,
        human_fact: None,
        background_busy,
        execution_num,
        termination_reason,
        provider: Some("agy".into()),
        prompt_digest: None,
    })
}

const AGY_OWNERSHIP_GAP: &str = "Antigravity exposes no child/background registry; a settled foreground turn cannot verify owned work. Inspect the agent and Recheck evidence.";

impl AgentProvider for AgyAdapter {
    fn descriptor(&self) -> &'static crate::agent::capabilities::HarnessDescriptor {
        static DESCRIPTOR: std::sync::LazyLock<crate::agent::capabilities::HarnessDescriptor> =
            std::sync::LazyLock::new(|| crate::agent::capabilities::HarnessDescriptor {
                supports_resume: true,
                auto_resume_on_startup: true,
                attention_capability: {
                    use crate::agent::capabilities::{AttentionCapability, AttentionLaunchMode};
                    use crate::agent::session_lifecycle::LifecycleKind;
                    AttentionCapability::Hook {
                        events: vec![
                            LifecycleKind::TurnCompleted,
                            LifecycleKind::BackgroundRunning,
                        ],
                        launch_mode: AttentionLaunchMode::SkipPermissions,
                        trust: Some("workspace trust".into()),
                        min_version: Some("1.0.0".into()),
                    }
                },
                circuit_observation: {
                    ObservationStrategy {
                        push: PushSource::Hooks(HookPush {
                            parse: parse_circuit_hook,
                            source: "agy_native_hook",
                            request_source: "agy_request_hook",
                            ownership_gap: Some(AGY_OWNERSHIP_GAP),
                            foreground: true,
                        }),
                        pull: PullSource::None,
                        turn_identity: TurnIdentity::None,
                        owned_work: OwnedWorkCoverage::Unavailable {
                            reason: "Antigravity exposes no child/background registry; settled turns cannot verify owned work",
                        },
                        final_report: FinalReportSource::TranscriptOrTerminal,
                        reconciliation: ReconciliationPolicy {
                            yielded_budget_ms: 30_000,
                        },
                        passive_watcher: None,
                        notes: StrategyNotes {
                            foreground: "Stop-hook turn receipts (fullyIdle settled vs background-busy); session-fenced with no per-turn token, never authoritative",
                            owned_work: "Antigravity exposes no child/background registry; settled turns cannot verify owned work",
                            final_report: "Transcript or PTY text may inform interpretation; complete native report unavailable",
                            reconciliation: "Durable Stop receipt replay with session and incarnation fences; input fencing is unavailable (no UserPromptSubmit binding), freshness recheck parks Unverified",
                        },
                    }
                },
                structured_chat: crate::agent::capabilities::StructuredChat::Projected,
                produces_readable_transcript: {
                    // Issue #1283: AGY writes per-conversation JSONL under
                    // `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/
                    // logs/transcript.jsonl`. `services::transcript_reader` knows the
                    // shape (`TranscriptFormat::Agy`), so the Node Digest rich layer,
                    // the `read_last_assistant_message` cheap digest, and the
                    // archived-node resume picker all hydrate AGY sessions.
                    true
                },
                supports_model_override: true,
                supports_extra_args: true,
                supports_prefill: true,
                prefill_auto_submits: true,
                available_on: { &[Platform::Windows, Platform::Linux, Platform::Macos] },
                effort_control: {
                    EffortControlKind::Closed {
                        allowed: vec![
                            "low".into(),
                            "medium".into(),
                            "high".into(),
                            "xhigh".into(),
                            "max".into(),
                        ],
                    }
                },
                permission_modes: {
                    vec![
                        PermissionModeOption::unattended(
                            "--dangerously-skip-permissions",
                            "Prompts off — tools run without asking (today's behavior; required for unattended runs).",
                        ),
                        PermissionModeOption::prompt(
                            "Prompts on (no flag)",
                            "Antigravity asks for approval like a human-launched session.",
                        ),
                    ]
                },
                ..Default::default()
            });
        &DESCRIPTOR
    }

    fn id(&self) -> &'static str {
        "agy"
    }

    fn ui(&self) -> UiMeta {
        UiMeta {
            label: "Antigravity CLI".into(),
            color: "#10b981".into(),
            icon: "G".into(),
        }
    }

    fn command_folders(&self) -> &'static [crate::agent::command_catalog::CommandFolder] {
        use crate::agent::command_catalog::CommandFolder;
        &[
            CommandFolder::ProjectSkills(".agents/skills"),
            CommandFolder::HomeSkills(".gemini/antigravity-cli/skills"),
            CommandFolder::HomeSkills(".gemini/skills"),
        ]
    }

    fn spawn_recipe(&self, _platform: Platform, _env_type: EnvType) -> SpawnRecipe {
        // Issue #2151: bare — no approval flags. The effective permission
        // mode contributes `--dangerously-skip-permissions` via
        // `permission_args` in `default_prepare`.
        SpawnRecipe {
            binary: "agy",
            base_args: Vec::new(),
            trailing_args: Vec::new(),
            windows_shell: WindowsShell::Direct,
        }
    }

    fn model_catalog_probe(&self) -> Option<crate::agent::model_catalog::ModelCatalogProbe> {
        Some(crate::agent::model_catalog::ModelCatalogProbe {
            binary: None,
            args: vec!["models".into()],
            stdin: None,
            effort_storage: crate::agent::model_catalog::ModelEffortStorage::EncodedInModel,
            allow_unlisted_models: false,
            login_home_env: None,
            env_remove: &[],
        })
    }

    fn parse_model_catalog(
        &self,
        stdout: &str,
    ) -> Result<Vec<crate::agent::model_catalog::HarnessCatalogModel>, String> {
        parse_agy_model_catalog(stdout)
    }

    fn permission_args(&self, mode_id: &str) -> Vec<String> {
        if mode_id == PERMISSION_MODE_UNATTENDED {
            vec!["--dangerously-skip-permissions".into()]
        } else {
            Vec::new()
        }
    }

    fn background_recipe(
        &self,
        platform: Platform,
    ) -> Option<crate::agent::background::BackgroundRecipe> {
        use crate::agent::{
            background::BackgroundRecipe,
            capabilities::{BackgroundPromptInput, BackgroundResultOutput},
        };
        let mut spawn = self.spawn_recipe(platform, EnvType::Windows);
        spawn.base_args = [
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--disable-slash-commands",
            "--dangerously-skip-permissions",
        ]
        .map(str::to_owned)
        .to_vec();
        let mut recipe = BackgroundRecipe::new(
            spawn,
            BackgroundPromptInput::StdinJsonUserEvent,
            BackgroundResultOutput::AgyJsonLines,
        );
        recipe.capability.max_prompt_bytes = Some(AGY_MAX_PROMPT_BYTES);
        Some(recipe)
    }

    fn ensure_workspace_trusted(
        &self,
        resolved: &ResolvedPath,
        _runtime: &LaunchRuntime,
    ) -> Result<(), String> {
        crate::agent::workspace_trust::ensure_trusted(resolved);
        Ok(())
    }

    /// AGY lifecycle hooks live in the project-local `.agents/` dir as
    /// `hooks.json` (issue #1285, #1367). The namespace key is
    /// `buildmesh-attention` so user-added sibling namespaces (other
    /// tools, custom automation) round-trip through a re-run untouched.
    fn provision_attention_hooks(
        &self,
        resolved: &ResolvedPath,
        _runtime: &LaunchRuntime,
        _node_id: i64,
    ) -> Result<(), String> {
        let agents_dir = Path::new(&resolved.host_path).join(".agents");
        std::fs::create_dir_all(&agents_dir)
            .map_err(|e| format!("failed to create .agents dir: {e}"))?;
        let hooks_path = agents_dir.join("hooks.json");
        let platform = if resolved.env_type == EnvType::Wsl {
            Platform::Linux
        } else if resolved.env_type == EnvType::WindowsInterop {
            Platform::Windows
        } else {
            Platform::current()
        };
        let pre = question_hook_command(platform, "PreToolUse");
        let post = question_hook_command(platform, "PostToolUse");
        ensure_hooks_json(
            &hooks_path,
            &hook_command(platform),
            pre.as_deref().zip(post.as_deref()),
            Some(Path::new(&resolved.host_path)),
        )
    }

    fn self_assigns_session_id(&self) -> bool {
        true
    }

    /// The `agy` TUI does not print its conversation UUID to stdout, so the
    /// PTY UUID regex can never match it (issue #1499). Capture runs from
    /// [`Self::after_fresh_spawn`] via the brain-directory poller instead —
    /// same shape as OpenCode (`ses_…`) and CommandCode (`sess_…`). Leaving
    /// this `true` would also risk binding a stray UUID from tool output.
    fn captures_session_id_from_pty(&self) -> bool {
        false
    }

    /// Start the brain-directory capture poller so `cli_session_id` is
    /// populated within ~1-2s of spawn. Without this, every AGY node keeps
    /// `cli_session_id = NULL` and is permanently skipped by
    /// `auto_resume_agent_nodes` (issue #1499).
    fn after_fresh_spawn(
        &self,
        node_id: i64,
        spawn_path: &str,
        env_type: EnvType,
        _app: &tauri::AppHandle,
    ) {
        crate::services::agy_session::start_capture_poller(
            node_id,
            spawn_path.to_string(),
            env_type,
        );
    }

    fn recover_suspended_session_id(
        &self,
        spawn_path: &str,
        env_type: EnvType,
        anchor_ms: i64,
        recorded_start: bool,
    ) -> Option<String> {
        crate::services::agy_session::find_historic_id_for_directory(
            env_type,
            spawn_path,
            anchor_ms,
            recorded_start,
        )
    }

    fn resume_args(&self, id: &str) -> Vec<String> {
        vec!["--conversation".into(), id.into()]
    }

    fn model_args(&self, model: &str) -> Vec<String> {
        vec!["--model".into(), model.into()]
    }

    fn model_encodes_effort(&self, model: &str) -> bool {
        split_effort_qualified_model(model).is_some()
    }

    fn prompt_acceptance_receipt(
        &self,
        node_id: i64,
        prompt: &str,
        context: crate::agent::provider::PromptAcceptanceContext,
    ) -> Result<Option<Box<dyn crate::agent::provider::PromptAcceptanceReceipt>>, String> {
        let node = crate::db::get_agent_node_by_id(node_id).map_err(|error| error.to_string())?;
        crate::services::agy_session::PromptReceipt::capture(
            &node,
            prompt,
            context == crate::agent::provider::PromptAcceptanceContext::StartupPrefill,
        )
        .map(|receipt| {
            receipt.map(|receipt| {
                Box::new(receipt) as Box<dyn crate::agent::provider::PromptAcceptanceReceipt>
            })
        })
    }

    fn prefill_args(&self, text: &str) -> Vec<String> {
        vec!["--prompt-interactive".into(), text.into()]
    }

    fn session_assign_args(&self, _id: &str) -> Vec<String> {
        vec![]
    }

    /// Issue #1287 — Antigravity's CLI accepts a native `--sandbox`
    /// flag ("Run in a sandbox with terminal restrictions enabled").
    /// Forwarded when the parent mesh has its `sandbox` toggle on, in
    /// addition to the orchestrator's outer platform-level containment
    /// (macOS Seatbelt, Windows restricted-token). The two layers are
    /// independent — the outer wrapper confines the filesystem; this
    /// flag confines the agent's own terminal-side operations.
    fn sandbox_args(&self) -> Vec<String> {
        vec!["--sandbox".into()]
    }
}

fn parse_agy_model_catalog(
    stdout: &str,
) -> Result<Vec<crate::agent::model_catalog::HarnessCatalogModel>, String> {
    #[derive(Default)]
    struct Group {
        label: String,
        bare: Option<String>,
        efforts: std::collections::BTreeMap<String, String>,
    }
    let mut groups: std::collections::BTreeMap<String, Group> = Default::default();
    for line in stdout.lines() {
        let Some((id, label)) = line.split_once('\t') else {
            continue;
        };
        let id = id.trim();
        if id.is_empty() {
            continue;
        }
        let label = label.trim();
        let (base, effort) = split_effort_qualified_model(id).unwrap_or((id, ""));
        let group = groups.entry(base.to_string()).or_default();
        if group.label.is_empty() {
            group.label = if effort.is_empty() {
                label.to_string()
            } else {
                label
                    .strip_suffix(')')
                    .and_then(|body| body.rsplit_once(" ("))
                    .filter(|(_, suffix)| suffix.eq_ignore_ascii_case(effort))
                    .map(|(prefix, _)| prefix.to_string())
                    .unwrap_or_else(|| label.to_string())
            };
        }
        if effort.is_empty() {
            group.bare = Some(id.into());
        } else {
            group.efforts.insert(effort.into(), id.into());
        }
    }
    let mut models = Vec::new();
    for (_, group) in groups {
        if group.bare.is_none() && group.efforts.len() == 1 {
            let (_, exact_model) = group.efforts.into_iter().next().unwrap();
            models.push(crate::agent::model_catalog::HarnessCatalogModel {
                id: exact_model,
                name: group.label,
                description: None,
                efforts: Vec::new(),
            });
            continue;
        }
        let Some(default_model) = group
            .bare
            .clone()
            .or_else(|| group.efforts.get("high").cloned())
            .or_else(|| {
                AGY_EFFORT_LEVELS
                    .iter()
                    .rev()
                    .find_map(|level| group.efforts.get(*level).cloned())
            })
        else {
            continue;
        };
        let mut efforts: Vec<_> = group
            .efforts
            .into_iter()
            .map(
                |(effort, model)| crate::agent::model_catalog::HarnessCatalogEffort {
                    name: effort.clone(),
                    description: None,
                    model: Some(model),
                    id: effort,
                },
            )
            .collect();
        efforts.sort_by_key(|effort| {
            AGY_EFFORT_LEVELS
                .iter()
                .position(|level| *level == effort.id)
                .unwrap_or(AGY_EFFORT_LEVELS.len())
        });
        models.push(crate::agent::model_catalog::HarnessCatalogModel {
            id: default_model,
            name: group.label,
            description: None,
            efforts,
        });
    }
    models.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(models)
}

#[cfg(test)]
// allow-test-in-production: moving the pre-existing adapter suite is outside this timeout repair.
mod tests {
    use super::*;
    use crate::agent::capabilities::{EffortControlKind, ResolvedAgentConfig};
    use crate::agent::launch::{
        assert_flag_followed_by_value, HarnessLaunchInput, SessionIdModeRef,
    };
    use tempfile::TempDir;

    fn read_hooks_json(project: &Path) -> serde_json::Value {
        let content = std::fs::read_to_string(project.join(".agents").join("hooks.json"))
            .expect("hooks.json not written");
        serde_json::from_str(&content).expect("hooks.json is not valid JSON")
    }

    fn provision_agy(project: &Path) {
        let path = project.to_string_lossy().into_owned();
        let resolved = ResolvedPath {
            host_path: path.clone(),
            spawn_path: path.clone(),
            raw_path: path,
            env_type: EnvType::Windows,
        };
        AGY.provision_attention_hooks(&resolved, &LaunchRuntime::default(), 0)
            .unwrap();
    }

    // Capability contract — issue #1286.

    /// Issue #1286: end-to-end descriptor pin. The Spawn Menu,
    /// resolver, and autopilot compatibility gate all consume this
    /// descriptor — drift here means the menu misroutes Antigravity.
    /// Mirrors the equivalent pin in `grok::tests`.
    #[test]
    fn capabilities_descriptor_advertises_effort_override() {
        let caps = crate::agent::capabilities::capabilities_for(&AGY);
        assert_eq!(caps.harness_id, "agy");
        assert!(caps.supports_resume);
        assert!(caps.supports_model_override);
        assert!(caps.supports_effort_override);
        assert!(caps.supports_prefill);
        assert!(AGY.descriptor().prefill_auto_submits);
        assert!(caps.requires_attention_hook);
        // Issue #1283: AGY writes per-conversation JSONL, so the
        // transcript reader can hydrate the Node Digest / archive picker.
        assert!(caps.produces_readable_transcript);
        assert!(!caps.is_plain_terminal);
        assert_eq!(
            caps.effort_control,
            EffortControlKind::Closed {
                allowed: vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "xhigh".into(),
                    "max".into()
                ],
            }
        );
    }

    /// Recipe pin: when the resolver forwards an effort value for agy,
    /// `default_prepare` must append `--effort <level>` to the recipe
    /// (issue #1286 acceptance criteria 5). The table-driven
    /// `capability_recipe_coherence` test covers this for every
    /// adapter; this focused pin makes the agy shape explicit.
    #[test]
    fn agy_recipe_appends_effort_arg_when_resolved() {
        let config = ResolvedAgentConfig {
            model: None,
            effort: Some("high".to_string()),
            extra_args: None,
            permission_mode: None,
            agent: None,
            display_mode: None,
        };
        let input = HarnessLaunchInput {
            routing: None,
            node_id: None,
            platform: Platform::Linux,
            runtime: EnvType::Windows,
            session: SessionIdModeRef::None,
            config: &config,
            prefill: None,
            sandbox: false,
        };
        let prepared = AGY.prepare_launch(input);
        assert_flag_followed_by_value(&prepared.recipe.base_args, "--effort", "high");
    }

    #[test]
    fn agy_recipe_does_not_pair_independent_effort_with_a_qualified_model() {
        let config = ResolvedAgentConfig {
            model: Some("gemini-4-neon-low".to_string()),
            effort: Some("high".to_string()),
            extra_args: None,
            permission_mode: None,
            agent: None,
            display_mode: None,
        };
        let input = HarnessLaunchInput {
            routing: None,
            node_id: None,
            platform: Platform::Linux,
            runtime: EnvType::Windows,
            session: SessionIdModeRef::None,
            config: &config,
            prefill: None,
            sandbox: false,
        };
        let prepared = AGY.prepare_launch(input);
        assert_flag_followed_by_value(&prepared.recipe.base_args, "--model", "gemini-4-neon-low");
        assert!(
            !prepared
                .recipe
                .base_args
                .iter()
                .any(|arg| arg == "--effort"),
            "an effort-qualified model must not receive a second independent effort argument"
        );
    }

    /// Issue #1287 — when the mesh has its `sandbox` toggle ON, the
    /// prepared recipe must carry `--sandbox` so the agy process
    /// itself runs in its own terminal-restricted sandbox (in addition
    /// to the orchestrator's outer wrapper).
    #[test]
    fn default_prepare_appends_sandbox_flag_when_mesh_sandbox_is_true() {
        let config = ResolvedAgentConfig::default();
        let input = HarnessLaunchInput {
            routing: None,
            node_id: None,
            platform: Platform::Linux,
            runtime: EnvType::Windows,
            session: SessionIdModeRef::None,
            config: &config,
            prefill: None,
            sandbox: true,
        };
        let prepared = AGY.prepare_launch(input);
        let args = &prepared.recipe.base_args;
        assert!(
            args.contains(&"--sandbox".to_string()),
            "agy recipe must carry --sandbox when mesh.sandbox=true; got args = {args:?}"
        );
        // The flag must appear AFTER the permission-layer flags
        // (`--dangerously-skip-permissions`, issue #2151) so it's grouped
        // with the harness's own switches, not the binary.
        let skip_perm = args
            .iter()
            .position(|a| a == "--dangerously-skip-permissions")
            .expect("unattended permission default carries --dangerously-skip-permissions");
        let sandbox_pos = args
            .iter()
            .position(|a| a == "--sandbox")
            .expect("--sandbox appended");
        assert!(
            sandbox_pos > skip_perm,
            "--sandbox must come AFTER the base recipe flags; got args = {args:?}"
        );
    }

    /// Issue #1287 — when the mesh has its `sandbox` toggle OFF (the
    /// default), `--sandbox` must NOT be added to the recipe. The
    /// orchestrator's outer wrapper also stays disabled, so the agent
    /// runs in its normal mode.
    #[test]
    fn default_prepare_omits_sandbox_flag_when_mesh_sandbox_is_false() {
        let config = ResolvedAgentConfig::default();
        let input = HarnessLaunchInput {
            routing: None,
            node_id: None,
            platform: Platform::Linux,
            runtime: EnvType::Windows,
            session: SessionIdModeRef::None,
            config: &config,
            prefill: None,
            sandbox: false,
        };
        let prepared = AGY.prepare_launch(input);
        assert!(
            !prepared.recipe.base_args.iter().any(|a| a == "--sandbox"),
            "agy recipe must NOT carry --sandbox when mesh.sandbox=false; got {:?}",
            prepared.recipe.base_args
        );
    }

    /// Adapter contract — `sandbox_args()` is the canonical source of
    /// truth for agy's sandbox flag shape. The default-prepare wiring
    /// should call it verbatim, so any future refactor that changes the
    /// flag (e.g. swapping `--sandbox` for `--no-sandbox=false`) trips
    /// this pin before the wire shape shifts.
    #[test]
    fn sandbox_args_returns_expected_flag() {
        assert_eq!(AGY.sandbox_args(), vec!["--sandbox".to_string()]);
    }

    // Attention hook injection — issue #1285.

    /// AGY's Stop payload carries the turn-end event in the simple
    /// `[{type, command}]` shape (no tool matcher — the whole turn is
    /// the event). It must POST to the attention endpoint and forward the
    /// hook's stdin as the body (`--data-binary @-`).
    #[test]
    fn inject_writes_stop_webhook() {
        let temp = TempDir::new().unwrap();
        provision_agy(temp.path());

        let hooks = read_hooks_json(temp.path());
        let attention = hooks
            .get("buildmesh-attention")
            .expect("hooks.json must own the buildmesh-attention namespace");

        // Stop uses the simple shape — index straight into the first
        // array element.
        let stop_command = attention["Stop"][0]["command"]
            .as_str()
            .expect("Stop command missing");
        assert!(
            stop_command.contains("/api/attention/"),
            "Stop must POST to the attention endpoint: {stop_command}"
        );
        assert!(
            stop_command.contains("--data-binary @-"),
            "Stop must forward the hook stdin as the POST body: {stop_command}"
        );

        assert_eq!(attention["PreToolUse"][0]["matcher"], "ask_question");
    }

    /// Re-running injection over an already-correct project is a no-op —
    /// re-spawns (resume / handover / re-spawn on a closed node) must
    /// not rewrite the file and risk churn on unrelated siblings the
    /// user has added.
    #[test]
    fn inject_is_idempotent() {
        let temp = TempDir::new().unwrap();
        provision_agy(temp.path());
        let hooks_first = read_hooks_json(temp.path());

        provision_agy(temp.path());
        let hooks_second = read_hooks_json(temp.path());
        assert_eq!(hooks_first, hooks_second);
    }

    /// Injection only owns the `buildmesh-attention` key — unrelated
    /// top-level keys the user added (other tools, custom automation)
    /// round-trip through a re-injection untouched.
    #[test]
    fn inject_preserves_unrelated_top_level_keys() {
        let temp = TempDir::new().unwrap();
        let agents_dir = temp.path().join(".agents");
        std::fs::create_dir_all(&agents_dir).unwrap();
        std::fs::write(
            agents_dir.join("hooks.json"),
            r#"{"custom_namespace":{"user":"kept"},"sibling":"keep-me"}"#,
        )
        .unwrap();

        provision_agy(temp.path());

        let hooks = read_hooks_json(temp.path());
        assert_eq!(hooks["custom_namespace"]["user"], "kept");
        assert_eq!(hooks["sibling"], "keep-me");
        // And the new namespace is in place.
        assert!(hooks["buildmesh-attention"]["Stop"].is_array());
    }

    /// A user's existing `hooks.json` that already owns a
    /// `buildmesh-attention` key survives intact — same namespace, just
    /// re-asserted with the current command shape (which is byte-for-
    /// byte identical, so no actual rewrite fires).
    #[test]
    fn inject_preserves_sibling_keys_alongside_our_namespace() {
        let temp = TempDir::new().unwrap();
        let agents_dir = temp.path().join(".agents");
        std::fs::create_dir_all(&agents_dir).unwrap();
        std::fs::write(
            agents_dir.join("hooks.json"),
            r#"{"buildmesh-attention":{"stale":"old"},"other":"kept"}"#,
        )
        .unwrap();

        provision_agy(temp.path());

        let hooks = read_hooks_json(temp.path());
        assert!(hooks["buildmesh-attention"]["Stop"].is_array());
        assert_eq!(hooks["other"], "kept");
    }

    /// The Windows hook command uses cmd environment syntax (`%VAR%`) and
    /// is a bare command because AGY supplies the shell. Unix uses `$VAR`
    /// syntax and likewise does not add a nested shell wrapper.
    #[test]
    fn hook_command_uses_platform_env_syntax() {
        let original = hook_command(Platform::Windows);
        let win =
            crate::env::decode_powershell_command(&original).unwrap_or_else(|| original.clone());
        assert!(
            win.starts_with(if crate::env::is_wsl_host() {
                "$OutputEncoding"
            } else {
                "curl.exe "
            }),
            "win: {win}"
        );
        assert!(!win.contains("cmd.exe /c"), "win: {win}");
        assert!(
            win.contains(if crate::env::is_wsl_host() {
                "$env:BUILDMESH_PORT"
            } else {
                "%BUILDMESH_PORT%"
            }),
            "win: {win}"
        );
        assert!(
            win.contains(if crate::env::is_wsl_host() {
                "$env:BUILDMESH_SESSION_ID"
            } else {
                "%BUILDMESH_SESSION_ID%"
            }),
            "win: {win}"
        );

        for platform in [Platform::Macos, Platform::Linux] {
            let unix = hook_command(platform);
            assert!(
                unix.starts_with(crate::env::unix_attention_curl()),
                "unix: {unix}"
            );
            assert!(!unix.contains("sh -c"), "unix: {unix}");
            assert!(unix.contains("$BUILDMESH_PORT"), "unix: {unix}");
            assert!(unix.contains("$BUILDMESH_SESSION_ID"), "unix: {unix}");
        }
    }

    fn host_platform() -> Platform {
        if cfg!(windows) {
            Platform::Windows
        } else {
            Platform::Linux
        }
    }

    /// Run a hook command the way AGY does, against a one-shot listener:
    /// returns the request head, the body it posted, and its stdout.
    fn deliver(command: &str, payload: &[u8]) -> (String, Vec<u8>, String) {
        use std::io::{Read, Seek, Write};
        use std::time::{Duration, Instant};

        // Allow for shell and PowerShell startup under concurrent verification,
        // in addition to curl's own two-second request timeout.
        assert!(command.contains("--max-time 2 "));
        let hook_budget = super::super::hook_test_support::budget(Duration::from_secs(2));

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + hook_budget;
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("AGY hook did not reach listener: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut headers = Vec::new();
            let mut byte = [0];
            while !headers.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).unwrap();
                headers.push(byte[0]);
            }
            let headers = String::from_utf8(headers).unwrap();
            let length: usize = headers
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(|value| value.trim().parse().unwrap())
                })
                .unwrap();
            let mut body = vec![0; length];
            stream.read_exact(&mut body).unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK")
                .unwrap();
            (headers, body)
        });

        let mut input = tempfile::tempfile().unwrap();
        input.write_all(payload).unwrap();
        input.rewind().unwrap();
        let mut shell = crate::process_util::command_no_window(if cfg!(windows) {
            "cmd.exe"
        } else {
            "/bin/sh"
        });
        let _cache_dir = super::super::hook_test_support::isolate_cache(&mut shell);
        shell.args([if cfg!(windows) { "/c" } else { "-c" }, command]);
        shell
            .env("BUILDMESH_PORT", port.to_string())
            .env("BUILDMESH_SESSION_ID", "741")
            .env("NO_PROXY", "localhost,127.0.0.1")
            .env("no_proxy", "localhost,127.0.0.1")
            .stdin(std::process::Stdio::from(input));
        let output = crate::process_util::run_command_with_timeout(
            shell,
            "AGY attention command",
            hook_budget,
        )
        .unwrap();
        let (headers, body) = server.join().unwrap();
        (headers, body, String::from_utf8(output.stdout).unwrap())
    }

    /// Run the host command the way AGY does and prove the Stop envelope
    /// arrives and stdout is valid JSON. On Windows AGY (Go) hands the command
    /// to `cmd.exe /c` as one MSVC-quoted argument, so embedded `"` reach cmd
    /// as `\"` — Rust's `Command::arg` quotes identically, which makes this a
    /// faithful replay. Quoted forms broke the `-H` header and turned the
    /// decision echo into `{\"decision\":\"allow\"}`, which AGY rejected
    /// ("failed to unmarshal result ... via protojson").
    #[test]
    fn host_hook_command_delivers_stop_and_prints_json() {
        let payload =
            br#"{"conversationId":"c-1","fullyIdle":true,"terminationReason":"completed"}"#;
        let (headers, body, stdout) = deliver(&hook_command(host_platform()), payload);
        assert!(
            headers.starts_with("POST /api/attention/741 HTTP/1.1\r\n"),
            "{headers}"
        );
        // HTTP allows optional whitespace after the colon; the quote-free
        // Windows form sends `Content-Type:application/json`.
        assert!(
            headers.lines().any(|line| line
                .to_ascii_lowercase()
                .strip_prefix("content-type:")
                .is_some_and(|value| value.trim() == "application/json")),
            "{headers}"
        );
        assert_eq!(body, payload);
        assert!(
            serde_json::from_str::<serde_json::Value>(stdout.trim()).is_ok_and(|v| v.is_object()),
            "AGY parses hook stdout as a JSON object: {stdout:?}"
        );
    }

    /// AGY's question dialog blocks without any Stop, so a node asking the
    /// user a question read Running (observed on 1.3.5). The tool hooks name
    /// their event in the URL because the payload does not, and the pre-tool
    /// hook must answer `allow`: AGY denied the question when it answered `{}`.
    #[test]
    fn question_hooks_report_the_event_and_allow_the_question() {
        let payload = br#"{"conversationId":"c-1","stepIdx":18,"toolCall":{"name":"ask_question","args":{"questions":[{"question":"Tea or coffee?","options":["Tea","Coffee"]}]}}}"#;
        for (event, expected_stdout) in [
            ("PreToolUse", serde_json::json!({"decision": "allow"})),
            ("PostToolUse", serde_json::json!({})),
        ] {
            let command = question_hook_command(host_platform(), event)
                .expect("a non-WSL host provisions question hooks");
            let (headers, body, stdout) = deliver(&command, payload);
            assert!(
                headers.starts_with(&format!(
                    "POST /api/attention/741?event={event} HTTP/1.1\r\n"
                )),
                "{headers}"
            );
            assert_eq!(body, payload);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(stdout.trim()).ok(),
                Some(expected_stdout),
                "{event} stdout: {stdout:?}"
            );
        }
    }

    /// The pre-tool decision is a gate, so the hooks fire for the question
    /// tool only and never touch any other tool call.
    #[test]
    fn hooks_json_scopes_question_hooks_to_the_question_tool() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hooks.json");
        ensure_hooks_json(&path, "stop-cmd", Some(("pre-cmd", "post-cmd")), None).unwrap();
        let hooks: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            hooks["buildmesh-attention"],
            serde_json::json!({
                "Stop": [{"type": "command", "command": "stop-cmd"}],
                "PreToolUse": [{"matcher": "ask_question", "hooks": [{"type": "command", "command": "pre-cmd"}]}],
                "PostToolUse": [{"matcher": "ask_question", "hooks": [{"type": "command", "command": "post-cmd"}]}],
            })
        );
    }

    /// AGY invokes hook commands through its own Windows shell wrapper. The
    /// command stored in hooks.json must therefore be a bare command rather
    /// than a second `cmd.exe /c "..."` wrapper. AGY also requires JSON on
    /// stdout for hook decisions, so the callback must fail open with allow
    /// even when Buildmesh is not reachable.
    #[test]
    fn hook_command_is_bare_and_fail_open() {
        let original = hook_command(Platform::Windows);
        let win =
            crate::env::decode_powershell_command(&original).unwrap_or_else(|| original.clone());
        assert!(!win.starts_with("cmd.exe /c"), "win: {win}");
        assert!(!win.starts_with('"') && !win.ends_with('"'), "win: {win}");
        assert!(
            win.contains(if crate::env::is_wsl_host() {
                "--exec curl"
            } else {
                "curl.exe"
            }),
            "win: {win}"
        );
        assert!(
            win.contains(if crate::env::is_wsl_host() {
                "$env:BUILDMESH_PORT"
            } else {
                "%BUILDMESH_PORT%"
            }),
            "win: {win}"
        );
        assert!(original.ends_with("& echo {}"), "win: {win}");
        assert!(
            !original.contains('"'),
            "cmd receives quotes as \\\": {original}"
        );

        let unix = hook_command(Platform::Linux);
        assert!(!unix.starts_with("sh -c"), "unix: {unix}");
        assert!(
            unix.contains("printf '%s\\n' '{\"decision\":\"allow\"}'"),
            "unix: {unix}"
        );
    }

    /// AGY's adapter contract: the harness still requires an attention
    /// hook (it's how Buildmesh learns a turn ended), and the harness
    /// has a transcript reader (issue #1283) so the Node Digest's rich
    /// layer populates alongside the spine.
    #[test]
    fn agy_declares_attention_hook_with_readable_transcript() {
        assert!(AGY.descriptor().requires_attention_hook());
        // Issue #1283: AGY writes per-conversation JSONL.
        assert!(AGY.descriptor().produces_readable_transcript);
    }

    /// Issue #1367: Verify that atomic write leaves no temporary `.tmp` residue.
    #[test]
    fn inject_leaves_no_tmp_residue() {
        let temp = TempDir::new().unwrap();
        provision_agy(temp.path());

        let agents_dir = temp.path().join(".agents");
        assert!(agents_dir.join("hooks.json").exists());
        // Verify no leftover .tmp files matching the pattern
        let entries = std::fs::read_dir(&agents_dir).unwrap();
        let tmp_files: Vec<_> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            tmp_files.is_empty(),
            "found leftover tmp files: {tmp_files:?}"
        );
    }

    /// Issue #1367: Verify that user-defined sibling namespaces in
    /// .agents/hooks.json are preserved across an inject.
    #[test]
    fn inject_preserves_user_defined_sibling_namespaces() {
        let temp = TempDir::new().unwrap();
        let agents = temp.path().join(".agents");
        std::fs::create_dir_all(&agents).unwrap();
        std::fs::write(
            agents.join("hooks.json"),
            r#"{"user-tool":{"Stop":[{"type":"command","command":"echo"}]}}"#,
        )
        .unwrap();

        provision_agy(temp.path());

        let parsed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(agents.join("hooks.json")).unwrap())
                .unwrap();
        assert!(parsed["user-tool"]["Stop"].is_array());
        assert!(parsed["buildmesh-attention"]["Stop"].is_array());
    }

    #[test]
    fn hook_provisioning_preserves_invalid_existing_configuration() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join("hooks.json");
        for original in ["{\"user-tool\":", "[]", "null", "\"user configuration\""] {
            std::fs::write(&path, original).unwrap();

            let result = ensure_hooks_json(&path, "echo callback", None, None);

            assert!(result.is_err(), "must reject existing config: {original}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
            assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn hook_provisioning_preserves_non_utf8_configuration() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join("hooks.json");
        let original = [0xff, 0xfe, b'{', b'}'];
        std::fs::write(&path, original).unwrap();

        let error = ensure_hooks_json(&path, "echo callback", None, None).unwrap_err();

        assert!(error.contains("failed to read agy hooks.json"));
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn hook_provisioning_reports_unreadable_path_without_replacing_it() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join("hooks.json");
        std::fs::create_dir(&path).unwrap();
        let sentinel = path.join("user-data");
        std::fs::write(&sentinel, "keep").unwrap();

        let error = ensure_hooks_json(&path, "echo callback", None, None).unwrap_err();

        assert!(error.contains("failed to read agy hooks.json"));
        assert!(path.is_dir());
        assert_eq!(std::fs::read_to_string(sentinel).unwrap(), "keep");
    }

    /// Issue #1367: Under `--dangerously-skip-permissions`, AGY automatically
    /// executes tools without prompting for user permission. PreToolUse is
    /// a blocking execution gate (requiring synchronous decision responses),
    /// not an async notification hook, so it is installed for the question
    /// tool alone and never gates any other tool.
    #[test]
    fn skip_permissions_mode_gates_only_the_question_tool() {
        let temp = TempDir::new().unwrap();
        provision_agy(temp.path());

        let hooks = read_hooks_json(temp.path());
        let attention = &hooks["buildmesh-attention"];
        assert!(
            attention.get("Stop").is_some(),
            "Stop hook must be present for turn completion and background detection"
        );
        for event in ["PreToolUse", "PostToolUse"] {
            let groups = attention[event].as_array().expect(event);
            assert_eq!(groups.len(), 1, "{event}");
            assert_eq!(groups[0]["matcher"], "ask_question", "{event}");
        }
        assert!(
            attention.get("Notification").is_none(),
            "Notification is a Claude/Grok concept; AGY uses Stop"
        );
    }

    /// Issue #1499: AGY self-assigns a UUID conversation ID but the TUI never
    /// prints it, so the PTY UUID regex can never capture it. Capture runs
    /// from `after_fresh_spawn` (brain-directory poller, same shape as
    /// OpenCode/CommandCode) — the PTY path must stay off so a stray UUID
    /// from tool output can't bind the wrong session.
    #[test]
    fn self_assigns_but_does_not_capture_from_pty() {
        assert!(
            AGY.self_assigns_session_id(),
            "AGY mints its own conversation UUID"
        );
        assert!(
            !AGY.captures_session_id_from_pty(),
            "AGY UUIDs are not PTY banners; capture is after_fresh_spawn (issue #1499)"
        );
    }

    #[test]
    fn model_catalog_live_shape_defaults_to_high_and_keeps_singleton_fixed() {
        let models = parse_agy_model_catalog(
            "gemini-4-neon-low	Gemini 4 Neon (Low)
gemini-4-neon-medium	Gemini 4 Neon (Medium)
gemini-4-neon-high	Gemini 4 Neon (High)
gemini-4-neon-xhigh	Gemini 4 Neon (XHigh)
gpt-oss-120b-medium	GPT OSS 120B (Medium)
",
        )
        .unwrap();

        let neon = models
            .iter()
            .find(|model| model.name == "Gemini 4 Neon")
            .unwrap();
        assert_eq!(neon.id, "gemini-4-neon-high");
        assert_eq!(
            neon.efforts
                .iter()
                .map(|effort| effort.id.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "medium", "high", "xhigh"]
        );

        let singleton = models
            .iter()
            .find(|model| model.name == "GPT OSS 120B")
            .unwrap();
        assert_eq!(singleton.id, "gpt-oss-120b-medium");
        assert!(singleton.efforts.is_empty());
    }

    #[test]
    fn model_catalog_groups_exact_effort_qualified_model_ids() {
        let models = parse_agy_model_catalog(
            "Fetching available models...\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-pro-orchestrator\tOrchestrator\n",
        )
        .unwrap();

        let neon = models
            .iter()
            .find(|model| model.name == "Gemini 4 Neon")
            .unwrap();
        assert_eq!(
            neon.efforts
                .iter()
                .map(|effort| effort.id.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "high", "xhigh"]
        );
        assert_eq!(neon.efforts[0].model.as_deref(), Some("gemini-4-neon-low"));
        assert_eq!(
            neon.efforts[2].model.as_deref(),
            Some("gemini-4-neon-xhigh")
        );
        assert!(models
            .iter()
            .any(|model| model.id == "gemini-pro-orchestrator"));
    }
}
