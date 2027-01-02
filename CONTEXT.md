# Buildmesh Context

Buildmesh is an orchestration platform for AI coding agents that work in parallel across meshes (repository roots) using Git worktrees.

## Language

**Agent Harness**:
The executor binary recipe (e.g. `claude` / `claude.exe`, `codex`, `agy`, `opencode`, `terminal`) that launches and communicates with an AI coding agent. Only the `Terminal` harness is always available; all others must be installed on the host and enabled by the user. A harness is distinct from the **Model Provider** whose models it runs (ADR-0014).
- **Model-Configurable Harness**: An **Agent Harness** that accepts dynamic model/provider overrides directly from Buildmesh's Mesh settings at spawn time (via CLI flags like `--model` or `--provider`). E.g., `Claude Code` (`anthropic`), `Codex`, `Antigravity` (`agy`), `OpenCode`.
- **Default-Only Harness**: An **Agent Harness** that ignores Buildmesh-level model/provider overrides and runs exclusively using its own local or global configuration file (e.g., `~/.pi/config.json`). E.g., `Pi Code` and the `Terminal` harness.
_Avoid_: Executor, runtime, provider (a harness is *not* a provider — see **Model Provider**).

**Model Provider**:
The credentials and billing identity a model request is served by (e.g. Anthropic, OpenAI, MiniMax, Kimi, DeepSeek, or a user-named generic key). Independent of the **Agent Harness** that runs it. Endpoint URL and model-tier remap live on the **Proxied Provider** pairing, not on the provider itself.
_Avoid_: Backend, service, vendor; account (reserve "account" for the stored `ProviderAccount` config row).

**Compatible API surface**:
The wire protocol a harness expects of its backend — Anthropic-compatible or OpenAI-compatible. A **Proxied Provider** is reachable by a harness only over a surface that harness speaks.
_Avoid_: Compatible provider (compatibility is a property of the connection, not the provider).

**Proxied Provider**:
A **Model Provider** that Buildmesh wires into a harness by injecting an API-compatibility shim at spawn — base URL + auth token + a model-tier remap — so a harness built for backend A serves models from provider B over a **Compatible API surface**. Buildmesh owns the glue and the credentials. This is the harness↔provider pairing Buildmesh's spawn menu enumerates. _Example_: *MiniMax via Claude Code* points `claude.exe` at MiniMax's Anthropic-compatible endpoint via `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`. (Generalises the former *Claude Code (Compatible API)* term.)
_Avoid_: Gateway, bridge, redirect.

**Native Provider**:
A **Model Provider** selected and authenticated *inside* a harness's own login (e.g. MiniMax configured within OpenCode). Buildmesh launches the harness and does **not** manage the credentials or surface the provider choice — provider selection stays in the harness, never in Buildmesh's spawn menu.
_Avoid_: direct provider; "built-in" (ambiguous — see Flagged ambiguities).
Buildmesh manages no native creds for *spawning*, but a **First-class Model Provider**'s fetcher may still read a harness-native subscription's **Usage Meter** transparently (e.g. the Claude Code subscription quota) when the harness is installed.

**First-class Model Provider**:
A **Model Provider** Buildmesh ships built-in knowledge of — brand identity (icon, accent colour), billing model, and a **Usage Meter** fetcher (Anthropic, MiniMax, Kimi). Renders its own brand mark and live usage on the Providers page. (issue #566)
_Avoid_: "built-in" (ambiguous — see Flagged ambiguities), supported provider.

**Generic Model Provider**:
A user-defined **Model Provider** — a display name and an API key, with no registry entry. Compatible API surface, base URL, and model-tier remap are chosen per **Proxied Provider** attach (so one credential may attach under Claude Code and under Codex with different endpoints). Spawns fine, but has no brand icon (neutral fallback) and **no usage integration** (Buildmesh can't know its billing API), so its Providers-page card shows a "usage not tracked" state rather than an empty gauge.
_Avoid_: Custom provider (acceptable synonym), unsupported provider.

**Usage Meter**:
One distinct usage reading of a **Model Provider** billing identity: a rolling quota, wallet, capped budget, uncapped spend, unlimited entitlement, externally managed account, or genuinely unavailable reading. A provider may have more than one, and any plan or billing-source label is provider-reported rather than inferred by Buildmesh.
_Avoid_: Balance (wallet-only sense), billing identity, quota (plan-only sense).

**Observed Session Telemetry**:
Local token and context-window counters captured from a Muse Session Protocol session (`session/tokenUsage`, `session/contextUsage`) and attributed to one Agent Node. Counted-once prompt totals stay distinct from raw input and from cache read/write. This is never remaining subscription quota, account allowance, reset time, or dollar spend, and it must not appear on account-level Usage Meter surfaces.
_Avoid_: Usage Meter, quota, remaining, spend.

**Observed Token Use**:
Per-node and per-**Mesh** token counts read from transcripts; never quota or spend ([providers](docs/development/providers.md)).
_Avoid_: Usage Meter, spend.

**Machine Load**:
Measured CPU and memory of this machine over a rolling window, attributed to each live **Agent Node**'s process tree (and through it to its **Mesh**), to Buildmesh itself, to the WSL VM and to other apps, with an estimate of how many more agents fit. It is local resource use, never token counts or provider spend.
_Avoid_: Usage (that is a **Usage Meter**), telemetry (that is **Observed Session Telemetry**), resource monitor.

**Usage Identity**:
The account and authentication source a harness-native **Usage Meter** represents — the credential the harness will actually use, not an inactive credential that happens to exist. Changing either denotes a different cached reading even when the **Model Provider** is unchanged.
_Avoid_: Provider identity (too broad), cache key (implementation detail).

**Spawn Option**:
An entry in the **Spawn Menu** representing a **Launch Configuration**, including its availability and any reason it cannot currently launch.
_Avoid_: Provider row, launch option, harness profile (the existing `HarnessProfile` struct is harness-only — don't reuse).

**Launch Configuration**:
A named startup recipe selecting one **Agent Harness**, an optional **Provider Route**, and supported model, effort, and extra-argument choices. An **Agent Node** retains its resolved recipe independently of subsequent edits or deletion.
_Avoid_: Harness profile (identifies the harness itself), Model Provider (identifies credentials and billing).

**Harness Login**:
One signed-in subscription account of a native **Agent Harness**, kept in its own harness home folder (`CODEX_HOME` for Codex, `MINIMAX_DATA_DIR` for MiniMax Code). The default login is the harness's ordinary home and is never stored; additional logins are named and apply to native launches only. With more than one login for a harness the **Spawn Menu** asks which login to launch with, a **Launch Configuration** may pin one, and each login is its own **Usage Identity** with its own **Usage Meter**.
_Avoid_: Account (reserved for **Provider Account**), profile (a Codex `config.toml` profile is a different thing).

**Provider Route**:
The technical connection between a **Provider Account** and an **Agent Harness**, owning the compatible API surface, endpoint, model translation, and verification. It references credentials without owning another copy.
_Avoid_: Launch Configuration, provider credential.

**Generated Launch Configuration**:
A **Launch Configuration** supplied from the provider catalogue for a compatible harness. Editing it makes its choices user-owned; deleting it does not recreate it automatically.
_Avoid_: Temporary configuration, inferred provider.

**Resolved Launch Plan**:
The effective harness, route, and launch settings for one **Agent Node**, with a reference to the credential source but no credential secrets.
_Avoid_: Provider Account, live defaults.

**Spawn Menu**:
The single, backend-derived, **Agent Harness**-grouped, user-ordered list of **Spawn Options**. Every spawn surface renders this one menu as-is.
_Avoid_: Provider menu, launch dropdown.

**Spawn Context**:
The fully resolved state Buildmesh carries mid-spawn — the loaded `AgentNode`, the resolved **Spawn Source** (so the provisioner can branch on Issue / PR / Manual adoption mode without re-reading the node row), the mesh-derived `base_ref` (post-fetch for PR/Issue spawns, mesh `base_ref` otherwise), the resolved `worktree_mode` (`"branched"` or `"detached"`), the `use_worktree` flag, the optional **Pre-spawn Worktree** claim, and the resolved `host_path` (Windows form for git operations). It is the boundary between *resolving* what to spawn and *provisioning* the on-disk Worktree Node. The provisioner (`git::worktree::provision`) reads these fields and returns one of `Reused` / `Adopted` / `Upgraded` / `Created`. What the provisioner owns beyond that, and which inputs stay with the launch phase, is in [agent-nodes.md](docs/development/agent-nodes.md).
_Avoid_: spawn state, spawn config, resolved spawn params; **Spawn Recipe** (that's the per-**Agent Harness** shell + env-var bundle, not the resolved state of one attempt).

**Spawn Source**:
The runtime classification of an **Agent Node** spawn — how it was triggered. One of three values: `Manual` (user clicked Spawn from the mesh panel — no `source_issue`, no `source_pr`), `Issue` (spawned from the Issues Probe — `source_issue` is set, the node carries a `gh{N}-` branch name), or `PullRequest` (spawned from the PR Probe — `source_pr` is set, the node carries a `pr{N}-` branch name). The Worktree Node provisioner uses Spawn Source to decide between the two Pre-spawn Worktree adoption modes: `Issue` and `PullRequest` move the pool's plain-slug directory to the node's `gh{N}-`/`pr{N}-` name (`git worktree move` + checkout to the resolved base SHA); `Manual` adopts the pool's pre-assigned slug as the node's own name and `git checkout -B` aligns the worktree's mode with the mesh's `worktree_mode`. Distinct from **Spawn Option** (which is a menu entry — what the user *could have* picked) and from **Spawn Context** (which is the resolved state of one attempt).
_Avoid_: spawn kind, spawn type, spawn trigger.

**Probe Context Lens**:
The ownership perspective of a Probe destination: **Host** for machine-wide provider and account state, **Mesh** for one repository workspace and its configuration, or **Agent** for one Agent Node's changes and history. A lens names what the destination is about; a focused Agent Node may still provide a secondary working-tree view for the Mesh-owned File Explorer Panel. A destination either reads the machine or follows the current Mesh or Agent Node selection — it never holds a captured subject of its own, so the selection is the only thing that decides what a destination is about and the inspector names the subject rather than offering a way to freeze it.
_Avoid_: active context, Probe scope.

**Probe View Tabs**:
A mutually exclusive navigation choice inside a Probe destination: which view the panel shows — whether an in-destination view (Project Settings sections, Circuits Activity/Queue/History/Manage) or a grouped destination (Files/Agent Changes, Issues/Pull Requests). Distinct from **Probe Filter Segments**: view tabs change what the panel is showing, never the data within a view.
_Avoid_: sub-tabs, view switcher, "tabs" unqualified (ambiguous with the working-set tab strip and **View Mode**).

**Probe Filter Segments**:
A mutually exclusive choice that reshapes the data within the current Probe view (Pull Requests open/closed, Agent History lifecycle/discovered) without navigating anywhere. Distinct from **Probe View Tabs**: filter segments change what the data within a view is, never what the panel is showing.
_Avoid_: filter buttons, toggle group, mode switch.


**Mesh**:
A project workspace scoped to a selected local folder. That folder may be a Git repository root, a subfolder of its nearest containing repository, or a filesystem-only folder for agents without worktree isolation. Different folder scopes can share one repository while remaining separate Meshes.
_Avoid_: Project, repo, folder

**Temporary Mesh**:
A **Mesh** whose folder Buildmesh created and deletes on discard ([ADR 0085](docs/adr/0085-temporary-mesh-owns-its-folder.md)).

**View Mode**:
The Workspace canvas's five-valued scope switch (`single` | `mesh` | `chat` | `pinned` | `all`) — what the canvas renders, and how. `single` solos the active node; `chat` shows the selected Mesh's **Channel**; both are excluded from the "grid" variants, and the other three are grid modes. **Mesh Grid** is scoped to the sidebar-selected Mesh and never guesses one: with no Mesh selected it is an explicit empty state, and entering it asks for a Mesh rather than picking one. Mesh selection is sticky — re-clicking the selected Mesh keeps that scope, and returns to it from a cross-Mesh mode, instead of clearing the selection. **All Nodes** carries a one-way invariant: `viewMode === 'all'` requires `selectedMeshId === null`, and it is the only route out of Mesh scope. The reverse is not required — a null mesh selection is also valid in `pinned` and `single` modes.
_Avoid_: layout mode, scope mode, canvas mode (the term is View Mode); "grid" alone (ambiguous with the underlying split-pane renderer).

**Navigation snapshot**:
The saved "where was I" position — the Shell Mode, the View Mode, the grid mode Single was entered from, the selected Mesh and the active Agent Node — kept as one versioned record so a relaunch restores the scope the user left instead of an empty canvas. It records where the user was LOOKING, never what should be running: restoring it launches, resumes and duplicates nothing. A subject that no longer exists is dropped and announced, never swapped for another one, and the canvas lands in a scope that is valid and useful.
_Avoid_: session state, workspace state, recent session (those name process lifecycle, not navigation).

**Shell Mode**:
The title-bar switch between `workspace` (the Mesh sidebar and canvas) and `relay` (the cross-Mesh **Relay**). The **Navigation snapshot** restores the mode the user left.
_Avoid_: app mode, tab; View Mode (the canvas switch).

**Relay**:
The cross-Mesh view: the **Fleet Rollup** projects live state with no model call (who needs the user, what stalled or is being worked on), and the **Relay Stream** is one timeline of promoted milestones, progress updates and direct exchanges.
_Avoid_: Fleet Chat, dashboard, inbox, feed.

**Channel** (in full, **Mesh Channel**):
A Mesh's persistent conversation of status, questions, pull requests and messages (`mesh_room` in code).
_Avoid_: Mesh Chat, room, thread.

**Uplink**:
One Agent Node as a conversation over its running terminal.

**Companion**:
The built-in in-app agent, reached from the Omnibar, a **Channel** or **Relay**. It proposes action cards that wait for the user's Confirm; one task runs at a time.
_Avoid_: Chief of Staff, assistant, superagent, Coordinator (the external supervisor).

**Agent Node**:
An interactive panel running a single agent execution process within its Node Working Directory.
_Avoid_: Session, pane, terminal node

**Worktree Node**:
An Agent Node owning an isolated checkout of its Mesh's containing Git repository. Its starting directory follows the Mesh's folder scope inside that checkout. The whole checkout is owned and removed together.

**Node Activity**:
A selectable part of an Agent Node's view: its primary agent, a related review agent, a build, run, or terminal activity, or its one **Browser Tab** (a web page). Related agents remain independent Agent Nodes with their own working directories and lifecycles.
_Avoid_: Subnode (implies lifecycle ownership), circuit node (a graph vertex)

**Pre-spawn Worktree**:
A warm Git worktree checked out to the latest commit of a Mesh's **Base Ref** in detached HEAD state, sitting in the **Pre-spawn Pool** ready to be adopted instantly by a newly spawned **Worktree Node**.
_Avoid_: Warm worktree, pre-warm worktree.

**Pre-spawn Pool**:
A persistent set of **Pre-spawn Worktrees** maintained on disk and tracked in SQLite to eliminate the cold checkout cost during agent spawn.
_Avoid_: Warm pool, worktree cache.

**Root Node**:
An Agent Node operating directly in its Mesh's selected folder, bypassing worktree isolation.

**Node Working Directory**:
The directory where an Agent Node starts and loads its scoped project instructions. For a Worktree Node it is the saved project folder inside the owned checkout; for a Root Node it is the Mesh's selected folder. A root-scoped project starts at the checkout root. The working directory can differ from the complete checkout used for repository-wide Git operations and cleanup.
_Avoid_: working path, repo path, node dir

**Node Turn**:
The point at which an Agent Node yields control back to the user — its agent has stopped and is waiting. Claude Code surfaces this as several hooks (the Stop hook = awaiting input, plus the catch-all Notification hook = idle prompt or permission prompt); each provider's payload is normalized (issue #1364) into a **Lifecycle Kind** (`work_resumed`, `turn_completed`, `input_required`, `permission_requested`, `question_requested`, `background_running`, `process_idle`, `session_exited`, `error`, `signal_unavailable`) carried on one `agent-lifecycle` event to both clients. A Node Turn fans out to independent reactions: the lifecycle transition (status → `ready` for a clean turn, `awaiting_input` when blocked on a permission/question, `running`-stay for background work), and considering an AI rename (session naming). The trigger is a clock tick, not a content source — naming's summary comes from the buffered PTY output, so the *kind* of yield never changes what gets named.
_Avoid_: turn signal, stop event, attention event, notification

**File Explorer Panel**:
A collapsible side panel displaying files and changes for a given Mesh or Agent Node.
_Avoid_: File tree panel, sidebar drawer

**Base Ref**:
The Git reference a new Agent Node's worktree is created from (default `origin/main`). Configured per Mesh; surfaced in the UI as "Fresh" (the Base Ref) vs "Head" (the Mesh's current checkout).
_Avoid_: Base branch, starting point, source branch

**Sandbox**:
An experimental, developer-only per-Mesh toggle that applies the host OS's process confinement to an Agent Node's execution process. What it guarantees depends on the launch target: on macOS, Seatbelt (`sandbox-exec` + a generated `.sb` profile, #497) confines the agent to its Node Working Directory and denies the rest of the machine, notably the home folder's credential stores (`~/.ssh`, `~/.aws`); on Windows, a restricted token (#528, ADR-0014 — pivoted off the original AppContainer, which hung `claude.exe`) restricts the process but does **not** deny filesystem reads or writes (deferred to #542); on Linux there is no backend (#828); and a WSL/cross-runtime launch is not contained at all. macOS fails closed — a Seatbelt profile that cannot be written refuses the spawn instead of running the agent unconfined (#2034). SSH agent forwarding (the `SSH_AUTH_SOCK` socket, not the private key) is granted into the macOS sandbox so Git fetch/push still authenticate. Stored on the `meshes` row and read at spawn, but **ignored entirely unless `BUILDMESH_SANDBOX=1`** — a shipped build never confines an agent regardless of this flag.
_Avoid_: jail, container (it is not a container), isolation mode

**Changed Files Section**:
The desktop File Explorer Panel's distinct view listing modified files with their addition/deletion line counts, sourced from the working-tree `get_git_status` (HEAD-relative, uncommitted-only). For the mobile Changes view's full since-branch set, see **Node Change Set**.
_Avoid_: Modified files list

**Node Change Set**:
The set of files an **Agent Node** changed since it branched from its **Base Ref** — committed *and* uncommitted work — diffed against the merge-base of the node's `HEAD` and `base_ref` (ADR-0005). One baseline resolves it (`resolve_base_tree`), and both readers hang off that one seam: the file-list (`node_changed_files` / `node_changed_summary`) and the per-file diff (`diff_node_file_against_base`), so a node's mobile Changes tree, its header counts, and its tapped diffs always agree on what "changed" means. Distinct from the HEAD-relative working-tree status the desktop **Changed Files Section** shows for an arbitrary path.
_Avoid_: diff set, review set, changed files (ambiguous with the desktop HEAD-relative view).

**Changed-file window**:
The bounded list a changed-file read returns when a changeset is larger than the read's ceiling (1,000 files): the first files of the changeset, each with its **exact** line counts, beside the **true total** of changed files and a summary folded over every changed file. A Node Change Set orders by review weight before taking the window; a count is not estimated — a file outside the window carries no count rather than a wrong one. Surfaces that show one say which window they show — "Showing N of M files changed" or "Showing the first N of M changed files." — and hide the aggregate line total, because a partial sum presented as the whole would be silently wrong. Issue #2928; the contract lives in [Git query cache](docs/development/git-query-cache.md#bounded-changed-file-reads).
_Avoid_: truncation, limit, page (it is a window over one changeset, not pagination).

**Drifted root**:
A Mesh whose root HEAD is not on the Base Ref's branch (e.g. the user parked the root on `feat/x` and forgot) — or is detached on a non-base commit. Surfaces as an amber `!` badge in the sidebar; one-click fix is "Restore root to base" in the mesh properties panel.
_Avoid_: Wrong branch, off branch, out of sync

**Base branch hostage**:
A condition where the Base Ref's branch (e.g. `main`) is checked out in one of the Mesh's worktrees, blocking `git checkout main` from the root. The health block names the holding worktree; the one-click fix is "Free base branch (worktree-name)".
_Avoid_: Branch locked, branch busy

**Unpushed commits on root**:
A Mesh whose root branch has local commits that aren't on its upstream — or has no upstream at all. The "Restore root to base" button refuses until the user pushes, branches, or resets the work, because a checkout would strand those commits in reflog.
_Avoid_: Local commits, un-pushed work

**Coordinator**:
An external, agent-agnostic supervisor that reads node state and drives nodes through Buildmesh's control API, rather than via the UI. The first coordinator is the user's remotely-hosted Hermes Agent (Nous Research). The built-in in-app agent is the **Companion**, not a Coordinator. Buildmesh stays a "dumb" driver — the orchestration intelligence lives in the Coordinator.
_Avoid_: Supervisor, orchestrator agent, Hermes (Hermes is one instance of a Coordinator, not the category), Companion (the in-app agent)

**Role** (API):
The authorization tier a request to the embedded HTTP/WS server resolves to, from its credential (issue #500, ADR-0015). Two **disjoint surfaces**, not a hierarchy: **Admin** — the root token, owning the mobile `/api/*` surface and the WebSockets; and **Coordinator** — the read- or drive-scoped tokens, owning `/nodes*`, `/meshes`, `/launch-configurations` and the `/mcp` endpoint (drive implies read). A credential is accepted only on its own surface: a Coordinator token on an admin route is `403 Forbidden` (valid but wrong role), distinct from `401 Unauthorized` (no valid credential). Credentials travel only in headers/cookies — `Authorization: Bearer` or the HttpOnly `bm_session` cookie — never a `?token=` URL parameter.
_Avoid_: permission level, scope (reserve "scope" for the read/drive split within the Coordinator role)

**Mesh Setup**:
An agent run that inspects a Mesh's repository and proposes its settings through a Mesh-scoped `/mcp` token; the user applies them (ADR-0076).
_Avoid_: auto-configure

**Device Session**:
A paired phone's own persistent credential on the Admin surface (issue #502, ADR-0018). Pairing — the first `POST /api/session` with the root token — mints a per-device token, stores its SHA-256 hash plus metadata (label, last IP, timestamps) in the `device_sessions` table, and hands the raw token back; the phone keeps it in its keystore (`localStorage` for the web SPA) and presents it thereafter instead of the root token. Because the token, not the IP, identifies the device, a phone keeps its session as it **roams** across networks; because each device holds a distinct token, the user can **revoke** one device — deleting its row blocks its next request, and a revocation signal force-closes any WebSocket it already holds — without disturbing the others or the root token. A Device Session is not permanent: it **expires** after an idle window (issue #589, ADR-0057); the sweep deletes the expired row. The idle clock is the row's `last_active_at`, which an authenticated request refreshes — so a device in use keeps its session however old its pairing is. Surfaced in the desktop "Authorized Devices" panel and the remote admin device routes (ADR-0018). A Device Session resolves to the **Admin** Role (above); the root token remains the pairing secret.
_Avoid_: device token (the token is one field of the session), login

**WS ticket**:
A short-lived (30s), single-use credential minted by the authenticated `POST /api/ws-ticket` and passed as `?ticket=` on a WebSocket upgrade (issue #500). It exists because a browser can't set headers on a WS upgrade and proxies strip cookies there; because a ticket can only be obtained through a cookie/header-protected fetch, a cross-site page cannot forge the upgrade. The ticket also carries the minting **Device Session**'s id, so a revocation can find and close the exact live socket that device opened. The ticket is **bound at mint time to a target** — a surface (`terminal` or `events`) and, for `terminal`, a specific node `id` (issue #551, in the request body); the upgrade rejects a ticket whose bound target doesn't match the requested one (`403`), and a target mismatch does **not** consume the ticket so a misrouted legitimate client can retry. The **binding** — not the 30s TTL — is the trust boundary: it narrows a leaked ticket from "any node the minting role can read" to "the single target the caller asked for", and makes a leak observable.
_Avoid_: WS token, handshake key

**Autopilot Circuit**:
A user-authored trigger-action graph on one Mesh — the composable replacement for the retired fixed Autopilot modes. Cycles are allowed only when every directed cycle is bounded by a `RetryLimit` or a `CollaboratorCheck` that requires approval. Newly created circuits start **disabled** (draft-first) so background pollers cannot fire while the graph is still being authored; **Trigger Now** still dry-runs a disabled circuit. The **blueprint** persists as `graph_json` on the `autopilot_circuits` row; a **Circuit Run** is one execution instance of it (`autopilot_circuit_runs`, deduped per `(circuit, trigger_identity)`); a **Circuit Step** is one circuit node's execution within a run (`autopilot_circuit_run_steps`; `pending_slot` = parked on a concurrency limit). A step owns the Agent Node and every child agent or background task it launches; ownership is explicit, and work does not silently detach from the step. **Verified lifecycle completion** requires the foreground work and every owned child or background task to have terminal evidence; a foreground yield or process exit alone is not enough. **Report-based handoff** is a separate decision: a fresh report bound to the current session and input can authorize the next circuit gate without claiming complete native ownership coverage. Known unfinished work, evidence conflicts and actual human requests still block that handoff unless a person moves the step on by hand; that push is an Operator-recorded Outcome, and an evidence conflict still blocks it. Neither kind of completion proves task correctness or grants review/merge approval. A classifier verdict interprets whether the task is complete or classifies the specific fresh review report it evaluated; it does not prove that work has terminated or satisfy separate permission or human-approval gates. If required evidence is unknown, the step remains an actionable **Unverified** checkpoint rather than auto-advancing. A harness's advertised capabilities describe possible observation sources; **Observation Confidence** records what Buildmesh actually established at runtime, distinguishing verified, degraded, unverified, and unavailable evidence. **Stable Work Identity** is a persisted key that matches a work item across callbacks and restarts, fenced by its run, step, and attempt; a PID, PTY text, timestamp, or in-memory correlation is not sufficient. An owned human-input request puts the step in **Needs input** without failing it; a clean parent yield cannot hide a pending child question, and permission, ordinary question, and review approval remain distinct. **Needs input** is a non-failing, potentially indefinite wait that ends only through the matching response, explicit pause or cancellation, confirmed work loss, or an operator-recorded outcome. **Observation Strategy** is harness-owned and ordered: a validated explicit pushed lifecycle hook is authoritative for the lifecycle fact it declares, then a harness-specific validated pull/reconciliation method may establish facts the hook does not cover; absent a validated strategy, evidence is unavailable rather than guessed from generic silence. A foreground completion hook does not override outstanding owned child or background work. **Missing lifecycle observation** enters a bounded, adapter-specific reconciliation path; if it cannot establish a current fact, the step becomes an actionable Unverified checkpoint rather than silently failing or waiting forever. An unsupported hook is an unavailable capability, while a stale or mismatched callback is a rejected observation. **Restart reconciliation** re-establishes ownership and evidence after an app restart; only identity-proven work may be reattached, while ambiguous work remains Unverified and never triggers an automatic replay. Decisions come from a pure stepper (`circuit::stepper`); the worker thread in `services::circuit_worker` observes live state and executes its effects. The ledger vocabulary above is the **stored** vocabulary; user-facing surfaces render a humanised label instead (`pending_slot` → "Queued", `blocked` → "Needs approval", `completed` → "Done") via `Circuits/runDiagnostics.ts`, keeping the raw token on a `data-run-state` / `data-step-status` attribute for tests and CSS (issue #1468). "Node" is overloaded: always qualify — *circuit node* (graph vertex) vs *agent node* (mesh session).
Pending Circuit Runs have a per-Mesh queue position and are admitted nearest-first; users may move, cancel, requeue a pause, or Start now a queued run over capacity (ADR-0028). Run capacity limits running runs, not fan-out. Cancellation terminalises the run before attached Agent Nodes are retired. Admission, leases and deletion are in [circuits.md](docs/development/circuits.md).
_Avoid_: workflow graph, pipeline (when meaning a Circuit), flow (when meaning the blueprint)

**Review Blueprint**:
The built-in local workflow for reviewing an Agent Node's work. It asks the Agent Node to publish a pull request, keeps one reviewer open across review rounds, and on approval asks the Agent Node to rebase its branch onto the pull request's base branch, resolve the merge conflicts that rebase produces, and squash-merge. The issue-driven form then verifies the merge on GitHub and closes the implementation agent only when the pull request is merged; otherwise it hands the agent back open. It can be inspected read-only and copied into an independent, editable Review-derived Circuit tied to the built-in behavior revision at copy time.
_Avoid_: Automated review loop, issue-driven PR review blueprint

**Cloud Session**:
A Claude or Devin cloud session, known by its pull request (ADR 0082, 0086).

**Hand-back**:
The end of a Circuit Run's control over the agents it did not close: the circuit stops observing and prompting them, and they stay open for the user. An approved review hands the implementation agent back after asking it to merge. A failed review keeps its reviewer open for inspection, conversation and continuation until approval or explicit disposal. Other helpers are retired on failure; cancellation retires helpers including the reviewer. The implementation agent stays open in every case, and is closed only by a squash-merge that GitHub confirmed.
_Avoid_: Release, detach

**Review-derived Circuit**:
An independent editable Circuit copied from the Review Blueprint and selectable when reviewing an Agent Node. It remains eligible for continuation only while its review contract is verifiable: a borrowed source, a separate reviewer, explicit approval, feedback to the source for requested changes, and a bounded review loop.
_Avoid_: Review preset copy

**Review Run Snapshot**:
The graph and effective reviewer configuration a run used, shown as read-only history. An explicit review extension replaces the executable graph with a review-only graph while retaining the earlier rounds in Circuit Run History; later preference changes do not alter the selected reviewer.
_Avoid_: Current blueprint, live configuration

**Review Extension**:
An operator request that increases a failed Review Circuit Run's round allowance by a chosen number of rounds and queues the next attempt with its retained reviewer on that same run. Earlier findings remain in its history, and the reviewer retains its conversation. Older runs whose reviewer was already retired start a new reviewer. A repeated request while that attempt is active returns the same run; cancellation requires a fresh review.
_Avoid_: Review Successor, Continued Review Circuit

**Review Behavior Revision**:
A revision identifying a change to the built-in Review Blueprint's behavior, such as its flow, instructions, approval, or recovery rules. Storage-format changes do not change the behavior revision.
_Avoid_: Graph schema version

**Circuit Run Context**:
The state one Circuit Run carries from advance to advance. It is one logical thing, stored in two halves. The decision-relevant half — the flags the stepper reads to decide — stays in the run's `context_json` column and is rewritten on every advance. The bulky half — an agent's report, a step's evidence, a trigger body — lives in the run's **Circuit Run Artifact** rows and is written once, read when something needs it. A run's context is not a log: it is the current state, so a cleared value leaves no copy behind. Reading a context means reading both halves, and changing one means saying what changes: a value that is set, a value that is removed, or a scope that is cleared. The projections an operator sees put the halves back together, because the review report and the trigger body are part of what the person is shown.
_Avoid_: transcript, event log

**Circuit Run Artifact**:
One bulky value of a Circuit Run's context, held apart from the run row so that rewriting the run's small state does not rewrite the value. An artifact is keyed by its run, the circuit node it belongs to and the attempt it belongs to; clearing a node's working state clears its artifacts with it. Which artifacts survive a change is the caller's explicit choice: a partial change leaves the ones it does not mention alone, a complete replacement drops them, and a removal or a scope reset clears them by name.
_Avoid_: attachment, side-car file

**Circuit Run History**:
The continuous record of work and recovery decisions within one Circuit Run. Retrying a Circuit Step adds another attempt to that history rather than replacing what came before. Each entry names its source and disposition beside its step/attempt identity and time, so waits, capacity waits, pinned configuration and review extensions are diagnosable uniformly. The default view shows only the key events (state changes, steps needing a person, operator actions); the bookkeeping behind them is one toggle away. A run is named after its implementation agent and timed from when Autopilot started it, not from when it queued.
_Avoid_: attempt snapshot, recovery session

**Run Recovery**:
A person's choice to reopen a failed Circuit Run at its failed step: retry the step as a new attempt, or record that they did its work themselves (an Operator-recorded Outcome) so the run continues. It is offered only where the engine can honestly continue, never for a review approval, a pull-request lookup or a spawn, and it keeps the earlier history.
_Avoid_: resume (that means restarting an archived agent session), skip

**Unverified Checkpoint**:
A Circuit Step whose outcome or owned work Buildmesh cannot currently verify, requiring evidence recheck or operator intervention. It is not itself a failure, a completion, or permission to proceed. A wait that clears without a person (the agent is still starting, still working, or has not yet published this turn's report) is not a checkpoint: the step stays Running until that wait resolves or its evidence window ends.
_Avoid_: failed step, stalled step

**Operator-recorded Outcome**:
A human-attested outcome for a Circuit Step, recorded with a reason. A person may also push a step that is still waiting on an agent, setting aside background-work or input-wait evidence they know to be stale; the override is named in the run's history and the note is optional. When that outcome finishes work a bounded review will look at again, and a round remains, the person is starting the next review pass, not approving it. When no round remains, recording the outcome stops the review. If that review can be continued, another pass is Review again after the run stops. A custom circuit is recovered by hand from the implementation agent. Neither recording approves the work. A repeat of an observation already recorded is not a new change to the run. It remains distinct from verified evidence and cannot satisfy separate permission or review-approval requirements.
_Avoid_: verified outcome, skip

**Handoff file**:
The file through which a Circuit gives an agent its full prompt, and the file the agent writes its final result to when it has finished. The terminal receives only a short pointer to the prompt file when the prompt is long, so the full text never depends on a terminal paste.
A harness with no hook or watcher is asked for a result file on every Circuit prompt, and the settled file is its **Result-file Turn Completion**: the only way such a harness tells a Circuit its turn ended. It proves a finished report, never a question, a permission or owned background work. For a harness that does report its lifecycle, the same file can recover a turn whose signal was lost.
_Avoid_: prompt file, result file, attachment

**Node Digest**:
A coordinator-facing read summary of a single Agent Node answering "what's going on, and does it need feedback?". Layered: an always-available spine from Buildmesh's own DB (lifecycle `status`, "needs feedback" = `awaiting_input`) enriched, for harnesses with a wired transcript reader, with semantic content read from the agent's on-disk transcript store. Non-supporting providers, or a transcript that fails to parse, degrade to the spine with the enrichment explicitly flagged unavailable (never silently omitted). Muse nodes may additionally carry **Observed Session Telemetry** when MSP token/context events have been ingested; that layer is omitted when there are no observations and is never a Usage Meter. The rendered terminal/TUI is deliberately **not** a digest source.
_Avoid_: Node summary, status payload, snapshot

**Node Glance**:
A person-facing, on-demand summary of what one Agent Node is doing: its latest tool call, the last message it wrote, the prompt it is working on, and how long it has been in its status and in its session. Shown on the phone's node screen and in a desktop hover card beside a sidebar row. It is shaped from the same transcript readers as the **Node Digest** and degrades the same way: a harness without a readable transcript still reports its timings, with the reason the transcript layer is missing. Read only for the node being looked at, never on a list poll.
_Avoid_: node summary, status preview, activity feed

**Blocked by**:
The list of GitHub issue numbers an open issue declares it depends on, parsed from the issue body's `**Blocked by**` markdown section (settext or ATX heading; `None` short-circuits to an empty list; `/pull/N` references are ignored — only `/issues/N` counts). Surfaces in the Issues Probe as a flag below the Spawn button when at least one referenced blocker is still in the repo's loaded open-issues set. The flag is a warn, not a gate — the Spawn button stays enabled so a user who's intentionally unblocking something can still proceed.
_Avoid_: depends on, dependency list, blocking issue (singular)

**Sandbox** (Agent Process Sandbox):
An experimental, developer-gated per-Mesh opt-in confinement for Agent Node PTY processes, exposed as the "Sandbox agent processes (experimental)" toggle in the Mesh properties. It is **only rendered and only honoured when `BUILDMESH_SANDBOX=1`** (#2034); a shipped build ignores the flag and never confines a process. When on, every Agent Node spawned in the Mesh runs under an OS-level confinement keyed to that node — macOS Seatbelt (`sandbox-exec`, #497) and the Windows restricted token (#528, ADR-0014) each implement their own backend, sharing the single `meshes.sandbox` column. The OS-specific spawn policy is decided at one seam (`sandbox::sandbox_enabled`, gated by `sandbox::sandbox_requested`) so the per-OS implementation is swappable; the Mesh/UI layer is OS-agnostic. On macOS the agent can read/write its own worktree and reach the network, with everything else denied by default, and a profile that cannot be written **fails the spawn closed** rather than launching unconfined. On Windows the restricted token fixes the AppContainer hang (#528) and loopback (#533) but does **not** deny home reads/writes — deny-by-default file confinement is tracked in #542 (a same-user token can't separate user files from the user-keyed kernel objects MSYS `bash` needs). Linux has no backend (#828) and WSL/cross-runtime launches are not contained. See `docs/adr/0014-pivot-windows-sandbox-off-appcontainer.md` (current) and `0012-windows-appcontainer-agent-sandbox.md` (the superseded AppContainer attempt).
_Avoid_: container (when meaning OS-level confinement), jail, restricted shell

## Relationships

- An **Agent Harness** runs models from a **Model Provider** either natively (a **Native Provider**, owned by the harness) or as a **Proxied Provider** (Buildmesh injects the compatibility shim)
- A **Proxied Provider** is reachable by a harness only over a **Compatible API surface** both share
- A **First-class Model Provider** may publish several Compatible API surfaces and so attach across harnesses (e.g. MiniMax to both Claude Code and Codex); a **Generic Model Provider** picks surface per attach from the target harness
- A **Model Provider** can be proxied through **zero or more Agent Harnesses** (one spawn-menu entry per pairing). Usage follows the **credential**, not the pairing: proxying *one* credential through several harnesses is still **one Usage Meter**, but a provider may have **several Usage Meters** (e.g. an Anthropic subscription *and* an API wallet)
- The Providers page lists only configured providers: self-auth first-class rows are always present (enable + billing); keyed first-class rows appear after the user adds them from the catalog; generics after the user creates them. A **Usage Meter** still appears on the Usage tab when relevant (harness installed or key set)
- Spawn surfaces (the sidebar, the Issues and Pull Requests probes, the Prompts probe, archived resume, and mobile) render the one **Spawn Menu** in the user-set harness order, with Terminal pinned last and **Proxied Provider** options nested under their **Agent Harness**. The Prompts probe hides options that cannot take an initial prompt, and archived resume hides options that cannot resume
- A **Proxied Provider**'s configuration splits by scope: the **credential (API key)** and (for first-class) **billing mode** are **global to the Model Provider**; the **Compatible API surface + endpoint URL + model-tier remap** are **per harness×provider pairing** and are edited only on the Harnesses page. Saving a key never auto-attaches a pairing — attach is explicit. A first-class provider's published surface→URL(+tiers) map prefills the attach form; the stored pairing is the source of truth at spawn
- A native **Agent Harness** (today, Codex and MiniMax Code) can have several **Harness Logins**; an **Agent Node** freezes its login in its **Resolved Launch Plan**, so resume keeps the same account
- A **Mesh** can have one or more **Agent Nodes**
- A **Circuit Run History** preserves the sequence of **Circuit Step** attempts, evidence, and **Operator-recorded Outcomes** within one **Circuit Run**
- An **Unverified Checkpoint** can be rechecked or given an **Operator-recorded Outcome**; that outcome stays distinct from verified evidence and approval
- An **Agent Node** operates on a child worktree or branch of its parent **Mesh**
- An **Agent Node** can run inside a **Sandbox Mode** to confine execution against the host OS, on a developer-gated experimental basis
- An **Agent Node** emits a **Node Turn** each time its agent yields control back to the user; attention-marking and session naming react to it independently
- A **File Explorer Panel** shows context for either a **Mesh** or an **Agent Node**
- A **Mesh** can have a **drifted root** if its root HEAD is not on the Base Ref's branch
- A **Mesh** can be in a **base branch hostage** state when one of its worktrees holds the Base Ref's branch
- A **Mesh** can have **unpushed commits on root** that block the recovery actions
- A **Mesh** can record a **Sandbox** preference; it is honoured only under `BUILDMESH_SANDBOX=1`, and what it confers then depends on the platform (macOS Seatbelt confines the worktree; Windows restricts the process without denying file access; Linux and WSL launches are not confined)

## Example dialogue

> **Dev:** "When the user spawns a new **Agent Node** under a **Mesh**, does it create a new Git branch?"
> **Domain expert:** "Yes, it creates a dedicated worktree branch tracking the selected starting point of that **Mesh**."

> **Dev:** "When the Issues Probe shows a red flag under an issue's Spawn button, what does that mean?"
> **Domain expert:** "The issue's **Blocked by** list contains at least one issue that's still open in this repo — the flag is a warn, not a gate, so Spawn still works if the user is intentionally unblocking it."

> **Dev:** "What happens if I flip on 'Sandbox agent processes' on a Mesh that's already running agents?"
> **Domain expert:** "Two things. The flag is read at spawn time, so already-running Agent Nodes are unaffected. And the toggle only exists at all when Buildmesh was launched with `BUILDMESH_SANDBOX=1` — in a normal install you cannot flip it, and a stored value is ignored. Under the gate, new Spawns from this Mesh get macOS Seatbelt confinement to their worktree, or Windows restricted-token process restrictions that do not deny file access; Linux and WSL Spawns are not confined."

## Flagged ambiguities

- "session" and "node" were used interchangeably. Resolved: we canonicalize on **Agent Node** for the user interface and domain model, while database/backend can use "session" for process lifecycle records.
- "state pollution" in worktrees. Resolved: Git worktrees are fully isolated, so parent Mesh cleanliness is not required when spawning new Agent Nodes.
- "Provider" was an avoided alias for **Agent Harness**. Resolved (ADR-0014): **Model Provider** and **Agent Harness** are distinct first-class concepts. "Compatible" moved off the provider onto the connection (**Compatible API surface**); a provider may expose more than one. The old **Claude Code (Compatible API)** term is now just a **Proxied Provider** instance.
- "built-in" was used for both *harness-native* providers (chosen inside the harness, e.g. OpenCode's own login) and *Buildmesh-shipped* providers (the #566 registry). Opposite concepts — resolved: say **Native Provider** for the former and **First-class Model Provider** for the latter; never the bare word "built-in".
