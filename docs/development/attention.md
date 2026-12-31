# Attention system, hooks, and node lifecycle signals

Status: current

User-facing counterpart: [Attention hooks Buildmesh installs on
disk](../user-guide.md#attention-hooks-buildmesh-installs-on-disk) discloses the
per-harness files written on disk and the loopback POST they make. Keep both in
sync when a harness's hook target or payload changes.

## Attention System

### Native interruption recovery

The `services::interruption_recovery` worker observes live Codex and MiniMax
Code sessions every five seconds. A repeat pass reuses the parsed result while
the source's length and modification time are unchanged, so a quiet session is
not read or parsed again. Codex stamps its rollout file. MiniMax Code stamps
the session manifest, `runtime-state.sqlite`, and that file's `-wal` when one
exists. A read that cannot prove the source stayed still is not cached, and the
continuation decision itself is not cached. `transcript_reader::interruption` reads
structured failures: Codex's latest `task_complete.error`, or MiniMax's
session-bound `local_runtime_sessions` and `local_runtime_session_agent_state`
rows with no accepted/newer ingress turn. It does not classify terminal output
or assistant prose. A failed Codex `task_complete` cannot satisfy native
successful-completion evidence.

MiniMax reads one SQLite snapshot, anchors ingress at the failed turn's primary
key, and uses its native partial indexes for accepted turns and newer sequences.
At most 1,025 newer ingress rows are inspected; more than 1,024 unrelated newer
turns makes the evidence unavailable. Missing indexes also defer recovery; the
observer never creates indexes in the provider's database. Query-plan tests pin
the indexed access paths.

Codex `server_overloaded` and observed MiniMax `50113` connection/internal-500
failures permit three continuation attempts, delayed 30 seconds, 2 minutes,
and 5 minutes. MiniMax `42212` token-plan exhaustion uses 15, 30, and 60 minutes.
The budget is shared across failures in one live process/session incarnation;
an uncertain delivery consumes an attempt and is not replayed. The worker
never changes the model, account, permission policy, plan or spending settings.
Codex `cyber_policy` (the Daybreak access message) and unknown failures require
inspection and never schedule a continuation.

`SessionLifecycle` publishes the failure as an Error observation in
AwaitingInput, including the retry delay or manual action. It rechecks
eligibility under the database transaction and process input guard. Each retry
rechecks the native failure, process/session incarnation, lifecycle revision,
and input version; typing, permission/question waits, explicit interruption,
new work, process exit, or changed ownership cancels it. Unavailable native
storage defers a pending retry instead of treating it as completion. Delivery
uses `prompt_delivery` with unobserved submission and its existing bounded
Enter reinforcement; submission is not a claim of harness acceptance.
Guarded notices expose cancellation and delivery outcome.

Active or retained failed Circuit agents stay under Circuit control; completed
and cancelled hand-backs can participate. Dead processes are not restarted by
this worker, and pre-launch errors are not replayed after resume. Native
schema changes fail closed. Reproduction evidence from November 5, 2026:
node 6559 recorded `cyber_policy` at 00:40 UTC and `server_overloaded` at 08:30
UTC. Recent MiniMax runtime rows additionally showed token-plan exhaustion,
connection/internal-server failures, and explicit local-runtime interruptions;
the last category is not automatically replayed.

### How It Works
Project-local hook files provisioned through `attention_hooks::provision_attention_hooks` are added to the repository's common `info/exclude` when they are untracked and not already ignored, also when the Mesh is a subfolder of the repository, so a harness hook file does not dirty a worktree or fail PR review checkout verification on repositories without the canonical agent-harness `.gitignore` block.
Agents signal they need user input via Claude Code hooks configured in `.claude/settings.local.json` (written by `inject_attention_hook` in `agent/spawn.rs`): a catch-all `Notification` hook (permission prompts, idle prompts, elicitations) plus a `Stop` hook (turn ended). Both run the same curl command, which forwards the hook's **stdin JSON** as the POST body (issue #878):

```
curl -sf -X POST -H "Content-Type: application/json" --data-binary @- http://localhost:$BUILDMESH_PORT/api/attention/$BUILDMESH_SESSION_ID || true
```

The command is wrapped in a session-harness gate — `if [ -z "$BUILDMESH_HARNESS" ] || [ "$BUILDMESH_HARNESS" = "anthropic" ]; then … || true; fi` — because `.claude/` is shared territory (issue #2864): Devin imports `.claude/` hooks when `read_config_from.claude` is enabled (the default) and any Claude-compatible harness can do the same, so a node the file was never provisioned for would otherwise POST cross-harness callbacks. The `if …; fi` form (not a `&&`-chained guard) is required because `unix_attention_curl()` expands to a `;`-separated shell-function definition off Windows, and a `;` would split the callback out of a list-level gate. `build_spawn_command` exports `BUILDMESH_HARNESS=<adapter id>` on every launch (forwarded through WSLENV for WSL guests) so the gate can tell the owning family; an unset variable preserves the contract for sessions spawned before it existed. The test `attention_hook_posts_only_for_the_owning_harness` executes the provisioned command — and a `;`-bearing function-definition variant of it — under `sh` with a stubbed `curl`, asserting empty stderr for a blocked harness.

The gate reads inherited environment, so it does not distinguish a Claude node
from a program that node launched. A Claude agent that runs `devin -p` in its own
checkout hands Devin `BUILDMESH_HARNESS=anthropic`, `BUILDMESH_SESSION_ID` and
`BUILDMESH_PORT`; Devin imports the same `.claude` hooks and its callbacks reach
the parent node, where an auto-rejected Devin tool call appeared as an unasked
Approve/Deny banner. The route therefore checks the callback's own identity:
Claude Code session ids are UUIDs, so on a Claude node a callback whose
`session_id` (or one of its aliases such as `sessionId`, `conversationId` or
`taskId`) is present but not a UUID (Devin's word slugs) is dropped before
classification and logged with the rejected id (`normalizers::normalize`;
pinned by `claude_node_drops_a_callback_whose_session_id_is_not_a_claude_session`,
`claude_node_keeps_permission_requests_with_a_uuid_or_no_session_id` and, through
turn fencing and lifecycle publication,
`devin_launched_by_a_claude_node_cannot_change_that_nodes_status`). A descendant
that sends a different, valid UUID — a nested `claude -p` — is dropped by the session fence
in `continuation::admit`. A descendant that sends no session id at all is still
indistinguishable and is admitted.

The hook reads `$BUILDMESH_PORT` (set per-agent in `spawn_environment`) at run time rather than baking a literal port, so it routes correctly across the 1992→1994 fallback and to the dev profile's 2992 when an agent is spawned by `buildmesh-dev`.

**Codex is a different contract.** Codex's hook runner launches the command in PowerShell (Windows, verified on 0.162, so cmd.exe-only syntax such as `& echo {}` is a parse error that surfaces as "Hook failed … exited with code 1") or `$SHELL -lc` (Unix), then `env_clear()`s down to a Core inherit snapshot. `BUILDMESH_PORT` / `BUILDMESH_SESSION_ID` are not in that snapshot, so the callback URL `http://localhost:<port>/api/attention/<node-id>` is baked in. The hooks are **launch arguments, not project files**: from a git worktree Codex loads the *main checkout's* `.codex/hooks.json` and ignores the worktree's own, so a file written beside the node is never read and a shared main-checkout file would be last-writer-wins across every worktree node. `AgentProvider::launch_hook_args` (called from `build_spawn_command_prepared`, which knows the node id) therefore emits `-c features.hooks=true` and one `-c hooks.<Event>=[…]` override per event: `SessionStart`, `Stop`, `PermissionRequest`, `UserPromptSubmit`, `PreToolUse` for `request_user_input`, catch-all `PostToolUse`, and `Interrupt`. Codex combines these with the user's own `hooks.json` hooks. The values are TOML literal strings, so the callback they wrap carries no quote characters of its own: a double quote is dropped by Windows PowerShell 5.1 on the way to a native program, and a single quote would force `toml_launch_string` to escape the value into a double-quoted string.

A Windows launch crosses **two** command-line budgets, and the tighter one belongs to the shell, not the process. Buildmesh hands `powershell.exe -NoLogo -NoProfile -EncodedCommand <script>`, which CreateProcess caps at 32,767 characters; PowerShell then runs an npm `codex.CMD` shim by delegating to `cmd.exe`, which parses only the first 8,191 characters of the line it is given and answers the rest with *The command line is too long.* on the node's own terminal. Moving the attention hooks onto the launch command line (#2184) left the launch within a few hundred characters of that 8,191 ceiling, so the PR reviewer's own review-policy prompt overflowed it and the node died mid-launch (the symptom that took node 5351 down). The callback is now PowerShell statement text (`env::windows_hook_callback_command`) rather than a nested `powershell.exe -EncodedCommand <base64>` payload — about 300 characters instead of 918, repeated once per event — which keeps a full 2,000-character prompt inside both budgets, and `spawn_environment::wrap` refuses a launch that cannot fit so an overflow surfaces as a spawn error instead of a mystery. The mandatory `command` field is a stub because Codex on Windows runs `commandWindows`; a WSL node keeps a POSIX `command`. `provision_attention_hooks` now only retires the handlers older versions wrote into `.codex/hooks.json` (in the spawn directory and the main checkout), never creating files and never touching the user's own entries. The callback is best-effort: errors are suppressed and the hook exits successfully if Buildmesh is unavailable or the node is stale. SessionStart is capture-only (`Decision::Ignore`): it persists `cli_session_id` from the hook payload but must not publish Ready or trigger Circuit observation or naming. Project trust (`ensure_codex_project_trusted`) is still required; `--dangerously-bypass-hook-trust` only skips hook-definition review. Resume argv is `codex resume [OPTIONS] <uuid>` — flags after the UUID are the optional prompt — modeled as `SpawnRecipe.base_args` (options) + `trailing_args` (session id, then prefill). The rollout poller (`services::codex_session`) remains the disk fallback and ignores `thread_source: subagent` files so a child thread cannot steal the stored id. Because each launch carries its own node id, Codex nodes can share a repository or worktree without redirecting each other's callbacks.

Windows-hosted Codex callbacks decode stdin as UTF-8 and post it as a JSON body
whose bytes must survive unaltered. PowerShell's default console and request
encodings can corrupt non-ASCII tool input or results into invalid JSON,
producing degraded signal health, so the callback pins
`[Console]::InputEncoding` to UTF-8 and sends the body as a UTF-8 byte array —
the body charset cannot be named in `Content-Type` because the `;` that
separates it would end the PowerShell statement. The Windows hook delivery
regression includes accents, CJK text, punctuation and emoji through both
PowerShell and cmd.exe.

`POST /api/attention/{session_id}` normalizes harness callbacks before publishing
through `node_turn` and `SessionLifecycle`. A clean completion lands in `Ready`,
a structured question or permission lands in `AwaitingInput`, and known pending
work stays `Running` with a `BackgroundRunning` observation. The lifecycle owner
commits status, observation timestamp and snapshot together before desktop/mobile
events or naming/autopilot consumers run. Node list reads restore that snapshot;
legacy attention-clear events do not carry authority to change client status.
See [Agent Node status observation](node-status-observation.md) for
ordering, health, recovery and harness capability limits.

Circuit input alerts retain an `agent-input` destination in the toast and
persisted notification history. `agentInputNotifications` formats the agent
and Mesh names, omits absent issue numbers, and reconciles removed agents after
a successful boot snapshot. A non-input status alone does not resolve a Circuit
intervention: Ready agents can still need help with blocked or missing reports.
Live reconciliation requires removal, renewed work or an input-to-other-status
change.
`AgentInputLink` uses the canonical `focusAgentNode` transition to select the
Mesh, solo the agent and select its activity tab. Opening marks the notice
read without answering or resolving the request.
The card also offers explicit notification dismissal without inferring that an
agent absent from the client store is gone. Pending identities refresh from both
the agent and Mesh stores, retaining the request text and notification identity.
Buttons containing the request use their visible contents as the accessible name.

### False-Yield Suppression (issue #878)

MiniMax Code Stop reconciliation reads the node's canonical `messages.jsonl`
and native task stores, resolved through its own session ID and
spawn environment. It does not apply Claude's task scanner to MiniMax's
temporary compatible hook transcript. Explicit and timeout-promoted launches
remain pending until native terminal evidence settles them. MiniMax 0.6.13's
`v2/sqlite/runtime-state.sqlite` retains task status in
`local_runtime_background_tasks`; the reader opens it read-only and matches
both the launched task ID and the canonical manifest's session ID. A terminal
status with an end time at or after native task creation settles failed,
cancelled and `lost` tasks too. `lost` is MiniMax's terminal startup-recovery
state when its runtime restarted before a task completed; it proves termination,
not successful work. The same terminal-status predicate reads native tool
receipts and database rows. Their last `task_output` can still say `running`, and unlike successful
commands they need not produce `background-tasks/<id>/summary.txt` or a later
terminal transcript receipt. A running or unknown native row remains pending;
missing SQLite storage retains the legacy receipt/summary behavior. An
unreadable native store, or an existing database missing the task table, is
unavailable evidence rather than a legacy fallback. Stop then degrades to an
attention mark. The idle-stall detector uses the same session-bound registry
reconciliation: an earlier failed or lost task cannot suppress a wake for
another task that finished after the last assistant activity. Its canonical
transcript path identifies the runtime store through the same resolver Stop
uses, without reading another home. If an existing registry is busy, corrupt or
missing its task table, wake detection returns no candidate even when a
`summary.txt` exists. This conservatively preserves a possible newer native
running-state veto. This is an intentional exception to the callback rule below:
the periodic wake probe emits no attention mark itself. A permanently unreadable
registry can suppress the nudge indefinitely without operator repair or a fresh
Stop callback. A fresh Stop still marks unavailable evidence, even when summaries
exist; a later probe resumes nudges once the registry is readable.
Missing or partial canonical history remains unavailable evidence. An
unanswered foreground tool call also leaves Stop completion evidence unavailable;
its matching native result must arrive before Stop can report Ready. The
native lookup runs even when the compatible transcript path is missing or empty.
If the first Stop precedes identity capture, it uses the validated callback
session of the already resolved workspace owner; application still requires the
existing generation and conditional identity fences.

Claude Code ends its turn when it launches background work (`run_in_background` Bash, timeout-backgrounded commands) and re-invokes itself when the `<task-notification>` arrives — so a Stop (or 60s-idle Notification) is *not* always "the user is needed". The route reads `transcript_path` from the hook payload and asks `transcript_reader::count_pending_background_tasks` for launched-but-unnotified task IDs; finish = a `<task-id>` notification with a **terminal** status — `running`-status notifications don't count. A launch needs both halves of one exchange: a `tool_result` promising "You will be notified when it completes" **and** the `tool_use` it answers, named as a launch-capable tool (`Bash` — the only tool Claude Code launches background work from), with the receipt opening the result text. Wording alone is not evidence, since a tool result carries text too: an agent reading this repository's own source sees both launch phrasings quoted back in a `Read` result, and no notification can settle the task that wording alone would have registered. A receipt with no launch-capable call behind it owns no task. Pending work → the Node Turn is published via `node_turn::publish_hook` with `background_running` (naming/autopilot still fire; no attention mark). Permission-prompt Notifications always mark, even mid-background-wait. For Stop and Notification attention callbacks, unknown evidence (empty/garbage body, unreadable transcript) degrades to marking. The periodic MiniMax wake probe has the conservative silence exception described above.

Claude Code can stop a background command through `TaskStop` without queuing a terminal task notification. The transcript scan also accepts a successful `TaskStop` result bound to the matching tool call and task ID. A failed stop, a request without its result, or unrelated tool output keeps that task pending. Stop and idle Notification callbacks use this same scan.

**Safety net:** `attention_autoclear.rs` arms on every mark; if the PTY then produces ≥512 bytes of output more than 3s after the mark with no user keystroke, the node flips back to `running` and `attention-cleared` is broadcast. The 3s grace absorbs the Stop-hook-vs-final-redraw race; the burst threshold ignores idle control-sequence trickle. This self-heals the cases the transcript scan can't see (hook-less providers, format drift, lost notifications). Every path that clears attention or accepts user input must call `attention_autoclear::disarm` (see `agent::process::write_to_agent`, `http::ws`, `coordinator::drive`, `circuit::delivery`). A user-submitted prompt resumes the node only through `session_lifecycle::on_user_submitted`, which owns the plain-shell rule (a Terminal node's Enter is shell input, never a "Running" turn); desktop IPC and mobile WebSocket/HTTP input both route through it.

### Cross-harness hook normalization (2026-09)

All structured attention callbacks enter `http::routes::attention` and are
normalized into the shared `agent-lifecycle` kinds. A clean `Stop` or native
idle event is `turn_completed`/`ready`; a permission or question callback is
`permission_requested`/`question_requested` and remains outstanding until its
matching resolution; input submission and permission resolution are
`work_resumed`/`running`. Errors, cancellation, malformed payloads, and
unreadable transcripts are degraded review checkpoints, never successful turn
completion. Background work is published as `background_running` without
attention until its terminal callback arrives.

Harness wire validation and mapping live in
`http::routes::attention::normalizers`, with one module per wired hook harness.
Dispatch uses the resolved node's harness, never a claimed payload provider or
another harness's classifier. Each module selects the fields it validates;
unrelated harness metadata cannot invalidate its callback. A **known** harness
whose adapter declares `attention_capability: None` has no dispatch arm on
purpose: a callback it still manages to deliver is dropped as noise rather
than marked, because the harness has no hook contract to degrade
(issue #2864). Unknown harness ids, unsupported events and malformed payloads
report `signal_unavailable` with degraded health and cannot mutate
turn/question/child correlation state.
Compatible hooks share envelope and tool mechanics, while event vocabulary and
observation strategy remain harness-owned. Explicit hooks are interpreted first;
only that harness's completion path may request transcript reconciliation.
Transcript reads run on the blocking pool after HTTP security checks, without
holding a database connection.

The route retains node/session ownership checks and delegates per-node callback
ordering to `attention::ordering`. Normalizers return observations and never
write node state. `node_turn` publishes the normalized lifecycle kind through
`SessionLifecycle`, then considers renaming only after an accepted lifecycle
commit. Replay fixtures and their evidence limits are documented in
[`src-tauri/tests/fixtures/attention`](../../src-tauri/tests/fixtures/attention/README.md).

The route keeps per-node ordering state and fences callbacks by provider turn
id/session id. Foreground activity is tracked separately from outstanding
questions, so a delayed background callback cannot publish `ready` in the
middle of a live turn. This matters for Kimi Code: a background
`AskUserQuestion` returns before its answer, so `PostToolUse` is correlation
only; a later `Notification` with `source_kind=background_task` and a terminal
`task.*` type resolves it after the foreground `Stop`. OpenCode question and
permission events are tracked by request id (with a conservative single-
request fallback), and child sessions cannot overwrite their parent. A native
OpenCode subagent is a child session: the plugin reports it as `subagent_start`
and `subagent_stop` under the parent's session id, which the route tracks like a
Claude Code subagent, so a parent `session.idle` while a child is alive publishes
`BackgroundRunning` rather than `ready`. Codex has
no permission-result hook, so its tool result or identified terminal `Stop`
resolves the attention route's approval marker. Circuit evidence applies a
stricter request identity contract: a permission callback without a request ID
retains an unresolved permission wait, and neither a generic Stop nor an
unrelated tool result resolves it. Native hooks are
provisioned only where the installed harness contract is verified; Terminal,
Freebuff, and unvalidated DeepSeek profiles retain explicit capability gaps
rather than guessing from PTY output. Perch has no hook file to provision:
its launch carries `HERDR_ENV`, `HERDR_PANE_ID` and `HERDR_BIN_PATH`, and Perch
2.4.147 then runs that program when its state changes. Buildmesh names its own
executable there (a generated shell script for a WSL node), which posts
`working`, `blocked` or `idle` to the attention route; the idle Perch reports
at boot, before any turn, is sent as `started` and ignored. Perch uses the
same variables to start its sub-sessions, so that program also answers Perch's
`pane split` call by starting the detached run Perch would otherwise start
itself. See the
[Perch notes](../learning/perch-harness-capabilities.md#attention). MiniMax's Agent-Plugin attention hook is
live: `requires_attention_hook` is `true` after the issue #1797 validation
delivered `Stop` from the installed 0.4.12 TUI. A native Windows 0.6.13 TUI
probe with an isolated BYOK model and hook collector captured SessionStart,
UserPromptSubmit and Stop. This validates native delivery and payloads, not the
running Buildmesh app's shared route. SessionStart captures identity when the
first turn starts; an empty TUI has not emitted it yet. Buildmesh provisions
`UserPromptSubmit` as `work_resumed`,
clearing attention when another prompt starts. Claude-compatible callbacks carry
the native turn identity in `prompt_id`, which the ordering fence uses to reject
a delayed Stop from an earlier turn. Buildmesh retains the inline
`.claude-plugin/plugin.json` hooks used by 0.4.12 and verified on 0.6.13,
runs `command` + `args` with no shell interpretation, and
`env_clear()`s `BUILDMESH_*` — so the shared callback URL bakes the ports. It
bakes every Buildmesh instance listening on the machine, not just the one
that spawned the node: the manifest is one user-global file, so naming only the
spawning instance's port made the most recent MiniMax spawn steal the other
instances' callbacks, and those nodes stayed `Running` forever because the
callback landed on an instance that does not own the node (issue #2343). The
instance list comes from `http::instances`, a machine-global registry of bound
ports whose entries a TCP-connect probe filters to the ones that answer; curl
reads the stdin body once and POSTs it to each URL, and the node-independent
route lets the owning instance accept the callback while the others discard it
as unknown. Every branch fails open, because the hook contract is that a
callback which cannot reach Buildmesh still exits successfully: `|| true` under
`sh`, `& exit 0` under `cmd.exe` (a redirection leaves the exit code alone), and
the same in the interop relay. Without it, one sibling that has exited would
surface as a hook error instead of a lost notification. See
[Remote Access](remote-access.md#multiple-instances-on-one-machine) for the
registry's location and lifetime. Native session/workspace payloads resolve the
node; the provisioned SessionStart handler is capture-only.
Only `TurnCompleted` is advertised: the launch pins Full Access
(`permissionMode: bypassPermissions`, a surgical one-line edit to
`<dataDir>/config.yaml` — the TUI has no permission flag), so no permission
signal is claimed. Its
`messages.jsonl` transcript is wired too (`TranscriptFormat::Mcode`); see
`docs/learning/mcode-harness-capabilities.md`. Muse's interactive TUI exposes
no hook/event flag, so its turn signal comes from `services::muse_watcher`,
which tails the durable
`~/.local/share/muse/sessions/…/session.jsonl` run boundaries (`runtime.session`
records with `payload.kind == "run"` and `event.kind == "terminal"`) and
publishes each as a Node Turn — a passive watcher, with
`requires_attention_hook = false` and `attention_capability = None`. Command
Code instead uses its native `Stop` hook on 0.26.22 and newer; its transcript
supplies report content but is not the live completion boundary. (Muse 1.3.0
does ship a claude-compatible plugin hook surface, but it is gated behind an
explicit `muse plugins approve` into a global plugin cache, and the node-local
`--scope project` install is refused until the workspace is trusted — issue
#1706 — so it is deliberately not provisioned; see
`docs/research/muse-attention-signals.md`.) Because
Buildmesh launches `muse --disable-approval`, a `PermissionRequested` signal is
impossible by construction and is not classified. Muse is additionally the only
harness shipped with its own always-on OS sandbox: Buildmesh bakes
`--disable-sandbox` next to the approval flag so the agent shell reaches the OS
credential store gh and git credential helpers resolve GitHub auth from (issue
#1788). See
`docs/learning/harness-attention-reliability.md` for the evidence matrix and
remaining limitations.

A turn the user cancelled is `turn_completed`/`ready` with the message "turn
interrupted by the user", not a failure: Codex `Interrupt`, Grok
`StopCancelled`, and an OpenCode `session.error` whose forwarded `error` names
`MessageAbortedError`. `StopFailure` and other OpenCode errors remain degraded
review checkpoints. Claude Code and MiniMax fire nothing for Esc, so
`process::watch_for_interrupt` handles a bare Esc or Ctrl+C written to a node
that is `running` or waits on a permission request: every `INTERRUPT_POLL` for
up to `INTERRUPT_ATTEMPTS` looks (MiniMax recorded an aborted tool three seconds
after Esc) it asks the harness's transcript reader (`interrupted_turn`),
stopping as soon as the node leaves that status revision. A question or any
other wait is left alone. It settles that exact revision to Ready only
if the transcript was written after the key press and its tail records
the interruption (Claude's `[Request interrupted by user…]` record; MiniMax's
aborted tool result, or a prompt left unanswered by an abort that rewrote the
file).

Antigravity's question dialog blocks the turn without a Stop, so its hooks file
also carries `PreToolUse` and `PostToolUse` matcher groups scoped to
`ask_question`. A pre-tool hook is a gate whose answer is required — AGY 1.3.5
denied the question when the hook printed `{}` — so it prints
`{"decision":"allow"}`, built on Windows by PowerShell from `[char]34` because
AGY passes every `"` to cmd as `\"`. Every other tool is untouched. AGY's
payloads name no event, so these hooks put it in the URL (`?event=PreToolUse`)
and the route names the payload before any parser sees it; unnamed, the
pre-tool payload's `transcriptPath` would read as a Stop receipt. A WSL-hosted
Buildmesh keeps the Stop hook only.

### Native session continuation (issue #2263)
A hook session id that differs from `agent_nodes.cli_session_id` is normally a callback from a previous process generation, and the ordering token drops it. Claude Code can also carry a **running** process into a *new* native session, in which case every later callback legitimately carries an id Buildmesh has never stored: the run then looks permanently busy and its Circuit cannot observe its own report. The transition is recorded in the transcript of the session it came from — `{"type":"continued-in","sessionId":<old>,"continuedInSessionId":<new>}` — and that record is the only evidence separating the two cases.

`http/routes/attention/continuation.rs` owns the seam, split by what each phase touches:

- `prove` resolves the chain through the Claude Code transcript reader (`continued_session_id`, which accepts only a well-formed record naming its own session, bounded at 8 hops). It is file I/O, so the route runs it on the blocking pool *before* the apply pass with no database connection held. A callback that already matches the stored identity returns without touching a transcript, and any harness whose `TranscriptFormat` is not `ClaudeCode` is never granted lineage — Cursor reuses the parser over its own store and never writes the record.
- `admit` performs the identity write: `db::adopt_continued_cli_session_id`, conditional on `cli_session_id = <old>` **and** `session_started_at` (the process generation read with the request) **and** a live status **and** no other live node owning the successor. A node that respawned, restarted or whose identity was captured elsewhere keeps the newer identity, so a retired process's successor callback is dropped instead of resurrecting its conversation.

`/clear` also moves a running Claude Code process into a new session, but writes no `continued-in` record. The chain walk therefore ends with `cleared_successor`: the hook's own transcript proves it is the stored session's successor when its first real user record is the `/clear` command and that record is no older than the stored session's last record. A clear that predates the stored session's activity proves nothing. Both proofs read the transcripts under the directory the harness ran in (`coordinator::enrichment::transcript_dir`): a worktree node's transcripts are keyed under its worktree, so reading them under the mesh root finds nothing and drops every successor callback as stale.

Only the chain's terminal session is adoptable. Absent, malformed or non-UUID records prove nothing (the declared id becomes a transcript filename on the next hop and reaches the harness as `--resume <id>`), a reversed record is never lineage, and an id the chain has already passed is superseded. Because the stored identity moves first and only then does the callback publish, the lifecycle observation and the Circuit's report read (`coordinator::enrichment::circuit_report_snapshot` → `readiness::prepare`, which requires `owner.session_id == agent.cli_session_id`) follow the successor together.

### Auto-Spawn Behavior
`AgentTerminal` component auto-spawns the agent when mounting an agent node with `status === 'idle'` and a `provider`. A harness whose sessions a person starts (`person_submits_prompts`, Freebuff) must never reach `idle` after it has run: the PTY reader's clean exit and `kill_agent` write `Suspended` for it instead (`reader::person_resumes_after_exit` with `session_lifecycle::on_pty_eof_suspended`, and `session_lifecycle::on_killed`), so only the person's Resume starts it again. It uses `fitAddon.proposeDimensions()` to get PTY size before calling `spawn_agent`. This couples terminal mount directly to agent spawn — debugging attention issues requires tracing this path.

## Agent Node ID Capture
Session IDs are **assigned, not captured**, for providers whose CLI accepts a caller-chosen id (Anthropic): the orchestrator mints a UUID up front, writes it to `agent_nodes.cli_session_id` *before* launch, and passes it via `--session-id <uuid>` (`agent/spawn.rs`, `SessionIdMode::Assign`; ADR 0024). The PTY reader thread's labeled-UUID sniff (`session_capture.rs`) runs **only** for self-assigning providers that print a UUID banner (Codex, Antigravity) — gated by `reader_should_capture_session_id` / `captures_session_id_from_pty` so there is exactly one writer per spawn (issue #651). Recent Codex TUIs often omit the banner: SessionStart (hook payload) and the rollout `session_meta` poller (`after_fresh_spawn`) are the load-bearing capture paths; PTY sniff is opportunistic. Antigravity also self-assigns UUIDs without printing them: `services::agy_session` scans transcripts past the mtime gate, reads matching launch `workspace_uris` from the sibling read-only `conversation_summaries.db`, and uses a single unambiguous decodable file root as an anchor when its path form matches the spawn directory; multi-root rows fall back to transcript Cwd. WSL guest paths and host UNC paths are not reconciled here; transcript Cwd follows the same limitation. Missing or unreadable summary data, blank rows, rows with no decodable root, and ambiguous multi-root rows fall back to transcript Cwd; malformed metadata for that conversation remains unverified. OpenCode uses an assigned `ses_…` identity (not a UUID): the adapter mints it before launch, persists it, and passes it through `--session <id>`, so there is no PTY sniff or local-store lookup. MiniMax Code (`mcode`) also self-assigns: native Windows 0.6.13 hook captures establish SessionStart delivery when the first turn starts, followed by UserPromptSubmit and Stop with the same session identity. These captures use a command collector, not the running Buildmesh app. Until a callback arrives, a new node has no stored session id; an empty TUI has not emitted SessionStart yet. The callback route binds a unique live node by conversation id and workspace (`services::mcode_session`), with a conditional write fenced by provider, workspace, process generation, and duplicate ownership. PTY sniff remains off. Don't replicate any of these paths — they are backend-only. `CLAUDE_CODE_SESSION_ID` is deliberately **not** used: Claude Code sets its `CLAUDE_CODE_*` vars *downward* into its own subprocesses, so a parent that spawns `claude` can't read it, and for Claude we already know the ID (we assigned it). See ADR 0024 and `docs/learning/opencode-harness-capabilities.md`.

Harnesses that publish their identity after launch (Codex, Command Code, Muse, Agy, Devin, Cline, Freebuff) share one poller, `services::identity_capture`. An adapter supplies a `CaptureSchedule` and a `find` closure that looks in its own store; Muse also passes a follow-up step that starts its watcher. The module owns the rest:

- **One launch.** Polling belongs to the process incarnation that started it and ends when that process exits (its terminal reader stops) or is replaced. The time that marks sessions as new is read when the harness is launched, not when the first poll runs. The write is `db::recover_live_cli_session_id`, conditional on the `session_started_at` read at launch, so a scan that outlives its launch cannot write to a later launch that has its own `session_started_at`.
- **Another path may win.** Each attempt first reads the stored identity. When the attention webhook, the PTY sniff or the Circuit recovery probe has stored one, capture ends without a scan.
- **Failures are retried.** A database error, an unavailable store or a refused write waits for the next poll. The give-up warning is logged once, at the end of the schedule, with the reason the last poll failed. A schedule without an end warns when a run of failures starts.

The fast retries are followed by 10s polls for ~5 minutes on the Codex, Agy, Devin and Cline schedules and ~10 minutes on Command Code, and by 60s polls to ~4 minutes on Muse, because an on-disk identity (brain transcript, `sessions.db` row) can land well after the fast window on a slow first boot or first prompt. Freebuff polls every 10s for the life of its process.

## Turn Counting and Node Naming

**Background inference** is an adapter capability, independent of interactive
prefill, turn hooks, transcripts, and resume. `AgentProvider::background_recipe`
returns both the invocation and its `BackgroundInferenceCapability`; the
generated catalog and settings pickers derive eligibility from that recipe.
`agent::background` owns launch validation, prompt transport (stdin, argument,
or file), authentication environment, and final-answer extraction (stdout,
result file, or structured events). Naming and Circuit classifiers share it.
Unknown harness identifiers are rejected instead of using the legacy database
parser's Claude fallback. Both consumers own descendant cleanup through
`BackgroundProcessGuard`; callers supply isolated directories and execution bounds.
Claude command resolution preserves PATH lookup and Windows native/npm install
fallbacks for both binary spellings, unless an executable override is supplied.
Extra CLI arguments are rejected because they can change this protocol;
provider routes require explicit support from the background recipe. Adding a
runner belongs in its adapter, without an orchestration allow-list. Naming
preflight failures release the reservation without using an inference attempt.
The next activity can retry after the user repairs the settings.

`session_naming.rs` names default-named nodes from initial dialogue. It
resolves the saved launch harness and actual node working directory, then reads
on a blocking worker. JSONL readers inspect the first 1 MiB, Cline reads its
document, and OpenCode queries its first 50 message rows. Devin reads the first
message marked as user input in the captured session's local database. The
configured naming backend receives up to four secret-scrubbed, role-labelled
messages with 4,000-byte text previews. Codex AGENTS.md injections, MiniMax's
leading programmatic-tool-calling control paragraph, and MiniMax's leading
reminder wrappers are filtered before truncation. Naming starts before the first
reply, so a request that only points at a file would otherwise be named after
the file. For up to two local text files the selected user messages reference,
the backend also receives a secret-scrubbed `referenced_file` excerpt of their
first 4,000 bytes. Files dropped into a terminal paste as absolute host paths and
are read as written. Relative and `@`-mentioned paths resolve against the
node's host working directory. Missing, binary and directory references are
ignored. Absolute Linux paths typed into a WSL agent are not translated.

An accepted prompt submission, work-resumed hook, or Node Turn can schedule
naming. Starting a run with a launch prompt or resuming a conversation can
also schedule it. Each node has one job at a time. The job checks for dialogue
with backoff for up to about a minute per activity, so a late session ID or
transcript write can be picked up during the same turn. Activity received
during a check can extend it. Unsupported harnesses keep the generated name.
Inference failures retry twice with backoff, with at most three naming
subprocesses running concurrently. Each attempt reads the current naming
backend setting. A rename is published only
after the database updates the expected name and conversation. Reset and
cleanup invalidate stale work. Set `BUILDMESH_DUMP_NAME_BUFFER=1` for an opt-in
dump of the selected dialogue and exact model prompt.

**Slug length is clamped, not refused.** `slug_with_retry` prefers the first hyphenated line, then fits the candidate: empty tokens collapse, the tail is dropped past five words, and the remainder is cut at 50 characters on a whole-word boundary, so a hyphen-joined answer keeps its subject and loses only its tail. The clamp applies to responses that were already hyphen-joined, because that is what the prompt asks for. A response with no hyphen anywhere is ambiguous — `fix auth token flow` is a name, `please rename it to fix auth flow` is a sentence — and joining those words cannot tell them apart, so that path only normalises: a run of three to five words inside the character cap becomes a name, while a run past five words or past the cap stays retry-worthy rather than being trimmed into a name that describes nothing. Both limits matter there, because the character cut would drop a sentence's last word just as the word count would. A dot between alphanumerics inside a word of a hyphenated answer is kept (`create-github-v0.1.3-release`), since auto-naming changes only the display name and the worktree identity was fixed at spawn; other punctuation is stripped rather than refused, while the spaced path still refuses it because that form carries no slug-shaped evidence. A candidate is refused when it cannot name the task at all: fewer than three words, leading digits or capitals, or leading words that exceed the cap on their own. The auto-name shape enforces a lowercase letter start, alphanumeric words with single dots between characters, and hyphens between words inside the length bounds — not meaning: a short word run of ordinary words passes it, which is why the spaced path's own limits do the work of telling a name from a sentence.

**Name uniqueness is load-bearing for Worktree Nodes.** A Worktree Node's `name` is also its `worktree_name`, its worktree directory, and (branched mode) its local branch — see `services/agent_node.rs` (`worktree_db_name = session_name`). Issue/PR spawns and Circuit spawn steps derive that name deterministically (`issue_node_name` / `pr_node_name` / `circuit_step_node_name` → `gh{N}-{slug}` / `pr{N}-{slug}`, plus the review variants), so a second spawn for the same issue or PR derives the same worktree path as the first. `git::worktree::provision_for_spawn` cannot recover from that: its warm path refuses the adoption because the branch is already checked out there, and its cold path's path-exists short-circuit hands the same directory to both nodes. (The warm-failure cleanup used to read "path exists" as "our move created it" and delete the other node's live worktree; it now only removes a target it created itself.) Any new spawn source that derives a name deterministically must therefore make it unique per Mesh — `session_naming::disambiguate_node_name` is the helper, and the PR pill's reviewer spawn (`create_pr_node` with `reviewer`) is the worked example.

## auto_resume_agent_nodes
On app restart, the frontend calls the `auto_resume_agent_nodes` command (`src/lib/tauri.ts` exposes it as `autoResumeAgentNodes`) which iterates all `Suspended` agent nodes with a `cli_session_id` and calls `spawn_agent_inner` with `SessionIdMode::Resume`. Whether a harness participates is `AgentProvider::auto_resume_on_startup()` (true for Anthropic, Codex, Cursor, OpenCode, Kimi, and others that opt in). A harness that returns false is left `Suspended` (`decide_startup_resume` → `SkipAdapterDeclines`) so the user can Resume / Regenerate from the UI.

## Early-Exit Detection
The PTY reader thread records `spawned_at`. If the reader exits within 3 seconds, the agent node is marked `Error`, `agent-lifecycle` is emitted (clients render status from it) and so is `resume-failed` (the toast). A node that is already `Error`, `Lost` or `Archived` keeps its status and gets only `resume-failed`. The message blames an expired session only when the launch was a `--resume`. This catches failed `--resume` attempts where the agent CLI exits because the session has expired. When the launch assigned a new session id, the lifecycle payload also carries `new_conversation_failed` (see [Failed launch of a new conversation](agent-nodes.md#failed-launch-of-a-new-conversation)).

## Expired Session Recovery & Start Fresh (issue #1306)
When a node transitions to `Error` status after an expired or invalid session ID fails to resume, `session_lifecycle::on_resume_failed` marks the status as `Error` but intentionally leaves `cli_session_id` intact (since `on_resume_failed` never writes the session id, preserving the ID for transient-failure retries).

To break unrecoverable restart loops where an expired session ID would otherwise be retried indefinitely:
- **Retry Resume (`↻` inline button):** Re-attempts spawning via `spawnAgent(node.id, node.provider)` with the existing `cli_session_id` (`SpawnIntent::Resume`) for transient failures (e.g. network blips or race conditions).
- **Start Fresh (Context Menu item):** Invokes `restartFreshAgent(node.id)` which calls `spawn_agent` with `resume = null` (`SpawnIntent::Fresh`). The backend `spawn_with_intent` pipeline detects `intent_replaces_conversation(&intent)` and executes `db::clear_cli_session_id(node_id)`, resetting `cli_session_id` to `NULL` in SQLite and launching the agent fresh in the existing worktree with correct terminal dimensions.

