# Fleet Chat Foundations Audit

- **Ticket:** #3280 ("Audit existing Mesh Chat, Companion, and Coordinator foundations")
- **Date:** 2026-12
- **Snapshot:** `0e678cfe2` (baseline before branching `research/fleet-chat-foundations`)

This audit inspects primary source code for Mesh Chat, Companion, and the Coordinator/HTTP/WebSocket surfaces to establish exact schemas, runtime limits, event capture rules, and cross-Mesh gaps relevant to scaling to ~50 Meshes / 17–18 active nodes.

---

## 1. Mesh Chat Rooms & Activity Recording

### 1.1 Schema & Retention (`src-tauri/src/db/mesh_room.rs`)

- **Table:** `mesh_room_messages` (`src-tauri/src/db/mesh_room.rs:18-42`), keyed by `UNIQUE (mesh_id, message_id)` with index `idx_mesh_room_messages_mesh_at ON mesh_room_messages(mesh_id, at, id)`.
- **Columns:** `id`, `mesh_id`, `message_id`, `author`, `kind`, `text`, `at`, `node_id`, `recipient`, `recipient_node_id`, `receipt`, `event`, `status`, `choices` (JSON), `request_key`, `pr` (JSON), `circuit` (JSON), `action` (JSON).
- **Per-Mesh retention:** `ROOM_RETENTION = 2000` (`src-tauri/src/db/mesh_room.rs:12`). Every insert executes a pruning `DELETE` keeping the latest 2,000 rows ordered by `at DESC, id DESC` **per `mesh_id`** (`src-tauri/src/db/mesh_room.rs:126-136`).
- **Size caps:**
  - `ROOM_MESSAGE_ID_MAX_BYTES = 200` (`src-tauri/src/db/mesh_room.rs:14`)
  - `ROOM_TEXT_MAX_BYTES = 64 * 1024` (`src-tauri/src/db/mesh_room.rs:16`)
  - In `src-tauri/src/services/mesh_room.rs:21-32`: `ROOM_CONTEXT_MESSAGES = 12`, `ROOM_CONTEXT_MAX_BYTES = 32_000`, `ROOM_SEND_MAX_RECIPIENTS = 32`, `ROOM_AUTHOR_MAX_BYTES = 200`, `ROOM_CONTEXT_TEXT_LIMIT = 400` (head 280 / tail 100), `ROOM_CHOICES_MAX = 32`, `ROOM_CHOICE_MAX_BYTES = 512`.
- **Action card text cap:** `ACTION_TEXT_MAX_BYTES = 4_096` (`src-tauri/src/services/mesh_room.rs:235`).
- **No cross-Mesh query or global room key:** Every DB read/write (`append_room_message`, `list_room_messages`, `room_message`, `latest_room_message_with_prefix`) requires a single `mesh_id: i64`. The only cross-Mesh query is `meshes_with_open_pull_request_cards()` (`src-tauri/src/db/mesh_room.rs:203-210`), which returns distinct `mesh_id`s that have `message_id` prefixed with `'pr/'`.

### 1.2 Deterministic Event Capture (`src-tauri/src/services/mesh_room_activity.rs`)

Two dedicated OS threads + one async event forwarder are started in `start(app)` (`src-tauri/src/services/mesh_room_activity.rs:627-646`):

- **`forward_events`** (`lines 648-663`) subscribes to `crate::http::events::subscribe()` (process-wide broadcast channel, capacity 256) and forwards:
  - `EventMsg::LifecycleChanged(payload)` -> `Work::Lifecycle`
  - `EventMsg::CircuitRunUpdated { run_id: Some(run_id) }` -> `Work::CircuitRun`
  - `RecvError::Lagged(_)` -> `Work::Sweep`
- **`mesh-room-activity` thread (`run_local`, `lines 665-706`):**
  - Periodic local backfill sweep every `LOCAL_SWEEP_INTERVAL = 120s` (`line 28`) across all agent nodes and all meshes (`sweep_local`, `lines 720-751`).
  - Backfill horizon: `ACTIVITY_BACKFILL_MS = 72 * 60 * 60 * 1000` (72 hours, `line 24`).
  - Deterministic message IDs prevent duplicates via `post_new` (`lines 387-400`):
    - **Status / Question:** `status/{node.id}/{event.timestamp}/{status}` (`line 179`). When `event.status == SessionStatus::AwaitingInput`, sets `event = RoomEvent::Question`, populates `request_key`, and attaches `choices` for `LifecycleKind::QuestionRequested` (`lines 177-197`).
    - **Transcript:** `transcript/{node.id}/{at}` (`line 223`). Triggered immediately on turn-ending lifecycle events (`ends_turn`, `lines 113-125`) and re-checked after `TRANSCRIPT_SETTLE_DELAY = 5s` (`line 31`, `line 688`). Deduplicates against the latest transcript text for the node (`lines 215, 422-433`).
    - **Pull Requests:**
      - Open: `pr/{node.id}/{pr.number}` (`line 254`), replaced only if `draft` or `title` changes (`lines 256-261`).
      - Merged/Closed: `pr-merged/{pr.number}` or `pr-closed/{pr.number}` (`line 302`); drops matching open `pr/{node_id}/{number}` cards atomically (`lines 303-307, 452-466`).
    - **Circuit Runs:** `circuit/{run.run_id}/{run.state}` (`line 372`) for terminal states `('completed', 'failed', 'cancelled')` (`src-tauri/src/db/mesh_room.rs:224`). Local sweep scans up to `CIRCUIT_RUN_SCAN_LIMIT = 100` recent finished runs per mesh (`line 32, 542`).
- **`mesh-room-github` thread (`run_github`, `lines 761-775`):**
  - Driven by `GithubSchedule` (`lines 550-615`).
  - `GITHUB_CHECK_SPACING = 60s` minimum per mesh (`line 29`).
  - `GITHUB_SWEEP_INTERVAL = 600s` (10 min) global sweep (`line 30`) over every mesh with at least one agent node or an open `pr/` card (`github_sweep_meshes`, `lines 753-759`).
  - Each due mesh calls `feeds::get_repo_pulls_blocking` for both `"open"` and `"closed"` feeds (`lines 26, 779-782`) and inspects `repository::repo_info` for each non-archived node (`lines 783-795`).

### 1.3 Recap / Digest Computation (`src-tauri/src/services/mesh_room_report.rs`)

- **Windows:** `ReportWindow::{Hour, Today, Day}` (`lines 12-29`). `Today` uses local midnight.
- **`digest(messages, since, until)`** (`lines 110-173`): Pure in-memory fold over a single room's full message list (up to 2,000 rows). Computes:
  - `merged` PRs, `opened` PRs (excluding any PR number seen as merged/closed in the room),
  - latest `questions` per speaker (`node_id` or `author`),
  - latest `finished` (`completed` | `ready`) and `failed` (`error` | `lost`) statuses per speaker,
  - `CircuitCounts { completed, failed, cancelled }`,
  - `updates` count (other `Node` | `Assistant` messages).
- **`summarize()`** (`lines 204-236`) also computes `open_now` across `i64::MIN..i64::MAX` (`lines 175-177`) and truncates item text to `REPORT_TEXT_CHARS = 400` (`line 10`).
- **Scope:** `report(mesh_id, window, now_ms)` (`lines 238-241`) is strictly single-Mesh and calls `mesh_room::list(mesh_id)`.

### 1.4 Unread / Read-State Tracking

- **No backend read-state table or API.** There is no `read_at` or unread cursor in SQLite or HTTP/WS routes.
- **Desktop-only `localStorage`:** `src/stores/meshRoomStore.ts:32-33, 84-179` tracks:
  - `readAt: Record<number, number>` under `buildmesh.mesh-chat.read.v1`
  - `memberReadAt: Record<number, Record<string, number>>` under `buildmesh.mesh-chat.member-read.v1`
- **Unread definition:** `isNewsworthy(message)` returns `message.kind !== 'user' && messageEvent(message) !== 'status'` (`src/stores/meshRoomStore.ts:165-167`). `unreadCount` counts newsworthy messages with `message.at > readAt` (`lines 169-174`). If `readAt[meshId]` is `undefined`, unread count is `0`.
- Because read state lives in desktop `localStorage`, mobile/Android clients cannot share or synchronize read cursors with desktop.

---

## 2. Companion Runtime & Action Cards

### 2.1 Execution Model & Concurrency (`src-tauri/src/companion/mod.rs`, `runner.rs`, `agent/background.rs`)

- **Strict single-active-task global lock:** `CompanionState(Arc<Mutex<Option<ActiveTask>>>)` (`src-tauri/src/companion/mod.rs:107`). Calling `start()` while any task is `"running"`, `"confirming"`, or `"cancelling"` fails with `"A Companion task is already active"` (`lines 122-130`). This is process-global, **not** per-Mesh.
- **Headless CLI subprocess execution:** Each step calls `infer()` (`src-tauri/src/companion/runner.rs:117-141`), which spawns the resolved `BackgroundLaunch` CLI (`runner.rs:29-41, 63-115`) via `tokio::process::Command` with:
  - `kill_on_drop(true)` and Unix `process_group(0)` (`lines 72-77`), plus `BackgroundProcessGuard` (`line 84`, `src-tauri/src/agent/background.rs:54`) to clean up descendants on timeout/cancel/exit.
  - Prompt passed on stdin (`stdin_prompt`, `line 135`), output collected from stdout/result file.
- **Subscription / env safety:** `BackgroundLaunch` builds an isolated temp directory (`runner.rs:46`), applies `env_remove` and recipe `env` via `spawn_environment::background_command` (`src-tauri/src/agent/background.rs:235-250`), and strips/overrides harness env per route compatibility (`background.rs:114-123`).
- **Hard limits & timeouts (`src-tauri/src/companion/runner.rs`):**
  - Per-turn CLI timeout: **180 seconds** (`line 111`).
  - Max stdout/stderr/output buffer: **262,144 bytes (256 KiB)** (`lines 53-59, 138`).
  - Max prompt budget: `MAX_PROMPT_BYTES = 512_000` (`line 170`), further clamped by `launch.max_prompt_bytes()` (`lines 172-176`). Older tool results are replaced with `DROPPED_RESULT`, then the latest tool result is truncated (`lines 224-255`).
  - Max tool-loop iterations per task: **24 steps** (`lines 276, 328`).
  - Spawn limit per task: `spawn_limit` clamped to **`1..=10`**, default **`5`** (`src-tauri/src/companion/mod.rs:25, 55`, `runner.rs:47`, `tools.rs:135-145`).
  - Input prompt cap: **1–16,000 bytes** (`src-tauri/src/companion/mod.rs:119`).

### 2.2 Tool Catalog & Mesh Scoping (`src-tauri/src/companion/tools.rs`)

`Tool` (`src-tauri/src/companion/tools.rs:16-82`) defines 15 JSON tools:

- **Read / UI tools (8):** `get_fleet_overview`, `list_nodes`, `inspect_node`, `list_github_issues`, `list_github_prs`, `get_circuit_summary`, `get_room_report`, `navigate_ui`.
- **Action / mutation tools (7, all gated by confirmation):** `spawn_worktree_nodes`, `message_nodes`, `create_github_issue`, `comment_on_github_issue`, `start_circuit_run`, `terminate_nodes`, `bulk_reconfigure_reviewers`.
- **Hard scoping when `task.mesh_id` is `Some(room)`:** `scope_call()` (`src-tauri/src/companion/tools.rs:253-314`) enforces single-Mesh isolation:
  - `GetFleetOverview` is rewritten to `ListNodes { mesh_id: Some(room), status: None }` (`lines 269-274`).
  - Cross-Mesh `mesh_id` or `node_id` on any tool fails with `"Target belongs to another Mesh"` (`line 254`).
  - `GetFleetOverview` and `ListNodes { mesh_id: None }` only return cross-Mesh data when `task.mesh_id` is `None` (the non-room Companion drawer).

### 2.3 Draft-and-Confirm Action Cards (`src-tauri/src/companion/actions.rs`, `effects.rs`)

- **State machine:** `RoomActionState` transitions `Proposed` -> (`Cancelled` | `Running` -> (`Succeeded` | `Partial` | `Failed`) | `Cancelled` if every target was `NOT_ATTEMPTED`).
- **`confirm_then()`** (`src-tauri/src/companion/actions.rs:167-240`):
  1. Publishes the `Proposed` card to the room first; if publish fails, nothing executes (`lines 174-176`).
  2. Suspends the task on `gate.confirm(describe(&card))` (`lines 177-182`), which stores a `tokio::sync::oneshot::Sender<bool>` in `CompanionState` and emits `companion://confirmation-needed` (`src-tauri/src/companion/mod.rs:206-242`).
  3. On approval, transitions card to `Running`, re-publishes, then runs `effect(Approved(mutation))` (`lines 188-195`). `Approved` has a private field (`actions.rs:56`) so mutations cannot run without passing through `confirm_then`.
  4. Publishes settled state (`Succeeded` / `Partial` / `Failed`) and returns a structured JSON summary to the LLM (`lines 206-238`).
- **Action card persistence (`effects.rs:366-384`):** `TaskGate::publish()` writes `action/{task_id}/{index}` via `mesh_room::record(..., replace=true, ...)` (`src-tauri/src/services/mesh_room.rs:248-272`). If `task.mesh_id` is `None`, `TaskGate::publish` is a no-op returning `Ok(())` (`effects.rs:368-370`) — meaning non-room/fleet Companion tasks do not persist action cards.
- **Validation caps (`effects.rs:12-16`):** `ISSUE_TITLE_MAX_BYTES = 256`, `ISSUE_BODY_MAX_BYTES = 32_000`, `ISSUE_LABELS_MAX = 10`, `MESSAGE_MAX_BYTES = 16_000`, `TARGETS_MAX = 10`.
- **Confirmation response is optimistic-concurrency guarded:** `CompanionState::respond(id, revision, approved)` requires an exact `(id, revision)` match (`src-tauri/src/companion/mod.rs:193-204`).

---

## 3. Coordinator & Cross-Mesh API Surface

### 3.1 Coordinator HTTP Routes (`src-tauri/src/http/router.rs`, `routes/coordinator.rs`, `routes/meshes.rs`)

- **Cross-Mesh reads (scope: `CoordinatorRead`):**
  - `GET /meshes` -> `routes::meshes::coordinator_list` (`router.rs:396-401`, `meshes.rs:44-68`): returns `{ id, name }` for every Mesh.
  - `GET /nodes` -> `routes::coordinator::list` (`router.rs:369-374`, `coordinator.rs:31-58`): returns layered `NodeDigest` array across all Meshes (spine + transcript enrichment + `observed_session_telemetry`).
  - `GET /nodes/{id}/log?tail=N` -> `routes::coordinator::log` (`router.rs:376-384`, `coordinator.rs:98-128`): transcript tail for one node.
  - `GET /launch-configurations` -> `Handler::ApiProviders` (`router.rs:338-343`).
- **Cross-Mesh drives (scope: `CoordinatorWrite`):**
  - `POST /nodes/{id}/prompt` -> `routes::coordinator::prompt` (`router.rs:386-394`, `coordinator.rs:189-303`): idempotent PTY write (`idempotency_key` required, max 256 bytes, `coordinator.rs:144`).
  - `POST /nodes/create` -> `Handler::AgentNodesCreate` (`router.rs:345-350`).
- **Security model (`src-tauri/src/coordinator/mod.rs:7-15`):** Off by default, LAN/loopback HTTP server (ports 1992–1994), separate SHA-256-hashed `coordinator_read_token` and `coordinator_drive_token`.
- **Gap:** The Coordinator API has **no** Mesh Chat room endpoints, **no** room digest/report endpoint, and **no** Companion task endpoints.

### 3.2 Room & Companion HTTP Routes (`src-tauri/src/http/router.rs`, `routes/room.rs`, `routes/companion.rs`)

All room/Companion HTTP routes require `RouteScope::Admin`:

- `GET /api/meshes/{id}/room` (`router.rs:580-589`, `routes/room.rs:19-29`): returns full message list (up to 2,000 rows) for one `mesh_id`.
- `POST /api/meshes/{id}/room/messages` (`router.rs:590-599`, `routes/room.rs:31-50`): body cap 128 KiB, accepts `{ text, recipients }`.
- `GET /api/companion` (`router.rs:610-616`, `routes/companion.rs:17-22`): returns current `Option<CompanionTask>`.
- `POST /api/companion/{task_id}/{cancel|respond}` (`router.rs:617-623`, `routes/companion.rs:24-77`): body cap 4 KiB; `respond` takes `{ revision, approved }`.
- **Gap:** No `GET /api/meshes/{id}/room/report` or cross-Mesh room summary route exists.

### 3.3 Event Sync Between Desktop & Mobile/Android (`src-tauri/src/http/events.rs`, `ws.rs`, `services/mesh_room.rs`)

- **Desktop Tauri IPC (`src-tauri/src/services/mesh_room.rs:424-434`):**
  - Emits `mesh-room-message` with full payload `{ mesh_id, message, dropped }`.
  - Frontend `watchMeshRooms()` (`src/stores/meshRoomStore.ts:355-370`) listens to `mesh-room-message` and patches the store incrementally.
- **Mobile/WS Broadcast Bus (`src-tauri/src/http/events.rs:14-68`, `ws.rs:56-87`):**
  - Channel capacity: **256** (`events.rs:77`).
  - Emits `EventMsg::MeshRoomUpdated { mesh_id }` (invalidation signal only, no message payload) and `EventMsg::CompanionTaskUpdated { task }`.
  - On `RecvError::Lagged(_)`, the WS loop **silently drops the gap and continues** (`ws.rs:80-83`).
- **Client adoption gap:** Neither `android/app/src/main` nor `src/mobile/` currently references `mesh-room-updated`, `companion-task-updated`, `/room`, or `/companion`. The backend push events and HTTP routes are already wired, but mobile UI consumption is absent.

---

## 4. Hard Constraints & Gaps for 50 Meshes / 17–18 Active Nodes

| Constraint / Gap | Evidence | Impact at 50 Meshes / 17–18 Active Nodes |
| --- | --- | --- |
| **Single global Companion task** | `CompanionState(Arc<Mutex<Option<ActiveTask>>>)` (`src-tauri/src/companion/mod.rs:107, 122-130`) | Only one Companion prompt can run or await confirmation across the entire app. Fleet Chat and per-Mesh chats would contend for the same slot. |
| **Per-Mesh-only room keys & queries** | `UNIQUE (mesh_id, message_id)` (`src-tauri/src/db/mesh_room.rs:38`); `list_room_messages(mesh_id)` (`line 144`) | No fleet room/channel key (`mesh_id` is `NOT NULL`). Aggregating across 50 Meshes requires 50 queries or a new fleet-scoped table/view. |
| **No action card persistence without `mesh_id`** | `TaskGate::publish` returns `Ok(())` when `self.mesh_id` is `None` (`src-tauri/src/companion/effects.rs:368-370`) | A cross-Mesh/fleet Companion task cannot persist draft-and-confirm cards in Mesh Chat history. |
| **Single-Mesh tool scoping when `mesh_id` is set** | `scope_call()` (`src-tauri/src/companion/tools.rs:253-314`) | Any room-attached Companion task is blocked from cross-Mesh reads/actions (`"Target belongs to another Mesh"`). |
| **GitHub polling fan-out** | `GITHUB_SWEEP_INTERVAL = 600s`, `GITHUB_CHECK_SPACING = 60s` (`src-tauri/src/services/mesh_room_activity.rs:29-30`); 2 feeds (`open`, `closed`) per mesh (`line 26, 779-782`) | Up to 50 meshes × 2 PR feed requests = 100 GitHub calls per 10-minute sweep, plus event-driven checks when turns end (capped at 1/min/mesh). |
| **Local backfill sweep cost** | `LOCAL_SWEEP_INTERVAL = 120s` (`mesh_room_activity.rs:28`); iterates all nodes & reads transcript glances (`lines 720-751`) | At 50 meshes / 18 active nodes (plus any non-archived idle/completed nodes), every 2 min runs `node_glance::read_blocking` for every node and scans up to 100 finished circuit runs per mesh. |
| **Broadcast channel lag drops** | Capacity **256** (`src-tauri/src/http/events.rs:77`); WS silently continues on `Lagged` (`ws.rs:80-83`) | High event bursts across 17–18 active nodes can overflow the 256-slot buffer; WS clients miss `mesh-room-updated` invalidations with no explicit resync signal. |
| **Desktop-only unread state** | `localStorage` in `src/stores/meshRoomStore.ts:32-33` | No cross-device read cursors or unread counts in SQLite/HTTP. |
| **WS ticket rate cap** | `DEFAULT_MAX_PER_WINDOW = 30` per `60s` per token (`src-tauri/src/http/rate_limit.rs:64, 70`), `MAX_BUCKETS = 10_000` (`line 89`) | Healthy for normal mobile reconnects; does not rate-limit HTTP room/coordinator reads. |
| **Companion step/output/spawn caps** | 180s timeout/step, 24 steps, 256 KiB output, 512 KiB prompt budget, 1–10 spawns/task (`runner.rs:53-59, 111, 170, 276`; `mod.rs:25, 55`) | Large 50-Mesh inventories/reports risk hitting `max_prompt_bytes` truncation (`CUT_NOTE`, `runner.rs:181-182`) and multi-step fleet operations hit the 10-spawn/task ceiling. |
| **No Coordinator/Mobile room-report endpoint** | `src-tauri/src/http/router.rs:369-401, 580-623` | External Coordinators and mobile clients must fetch raw `/api/meshes/{id}/room` (up to 2,000 rows per Mesh) instead of a server-computed digest. |
| **Mobile client lacks room/companion UI** | No matches in `android/app/src/main` or `src/mobile/` | Desktop-only today; Android/mobile needs new UI/client wiring to consume `EventMsg::MeshRoomUpdated`, `/api/meshes/{id}/room`, and `/api/companion`. |
