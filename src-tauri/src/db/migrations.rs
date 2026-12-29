//! Schema-evolution registry — the single source of truth for "what does
//! the current schema look like, and how do we get there?" (issue #249).
//!
//! ## The bug class this exists to fix
//!
//! Before this module, schema evolution lived in **three overlapping
//! mechanisms** that every column change had to touch in sync:
//!
//! 1. A version-gated migration in `migrate_if_needed` (line numbers
//!    that drifted as the file grew).
//! 2. A `pub(crate) fn ensure_<table>_<column>` safety net called from
//!    `init()` after `migrate_if_needed` — these were the safety nets
//!    for DBs whose `schema_version` was bumped past N without the
//!    column being added.
//! 3. Inline `COALESCE(col, ...)` defaults in `MESH_COLUMNS` so the read
//!    projection didn't error on a briefly-missing column.
//!
//! The comment at `db/mod.rs:101-106` (pre-#249) explicitly warned future
//! developers not to "fix" the `projects` table guard, because the inner
//! `migrate_projects_*` helpers still referenced the renamed-away
//! `projects` table and would crash on a v6+ schema. The safety nets
//! themselves were historically the cause of the migration bugs they
//! were meant to fix — a column added in the version-gated migration
//! but missing from the safety net would silently skip a vN-1 → vN
//! upgrade's column add (the `test_v8_to_v9_adds_source_issue_via_safety_net`
//! regression is the canonical pin).
//!
//! ## What this module owns
//!
//! [`evolve_to`] is the **single public entry point** for schema
//! evolution. It owns:
//!
//! - the version-by-version migration steps (column adds, one-shot
//!   backfills),
//! - the read-side `COALESCE` defaults (via [`ColumnSpec::read_default`]
//!   and [`mesh_columns_projection`]),
//! - the `schema_version` probe and the post-migration bump,
//! - baseline-table materialisation before columns are evolved, and
//! - canonical-index installation after every migrated column exists.
//!
//! A new column becomes "add a [`ColumnSpec`] entry to
//! [`all_column_specs`] and you're done" — one place, not three.
//!
//! ## The shape of `evolve_to`
//!
//! The runner has one ordered schema pipeline:
//!
//! 1. **Baseline tables** — materialises the current table definitions with
//!    `CREATE TABLE IF NOT EXISTS`. This is harmless for an existing database
//!    and gives direct [`evolve_to`] callers the same starting point as app
//!    startup.
//! 2. **Version-gated pass** — runs only if `current_version <
//!    target_version`. Walks [`all_column_specs`] in order and
//!    `ALTER`s every column whose `version > current_version`. Runs any
//!    [`OneShotBackfill`] entries whose `version > current_version`.
//!    Bumps `schema_version` to `target_version` on success.
//! 3. **Always-run pass** — re-runs the entire column list (the
//!    `pragma_table_info` check makes the loop a no-op on present
//!    columns; the bug-class regression lives here), then runs every
//!    [`AlwaysStep`] (idempotent data migrations + DROP IF EXISTS).
//! 4. **Canonical indexes** — creates every index once, after the column
//!    passes complete. An index can therefore safely depend on a column added
//!    in any schema version.
//!
//! The two passes share the column registry, so the bug class
//! "migration adds the column, safety net doesn't, vN-1 → vN upgrade
//! silently skips" is structurally impossible: the migration step IS
//! the safety-net step.
//!
//! ## Pre-v6 dead code
//!
//! The pre-v6 `migrate_projects_*` helpers and the `projects` table
//! guard in the old `migrate_if_needed` referenced tables that have
//! not existed since v6 (six years and 26 versions ago). They were
//! kept alive solely by tests simulating v2 → current upgrades —
//! tests that pinned a hypothetical path no production DB can ever
//! exercise. They are now deleted. The bug class they guarded against
//! (v6+ DBs bypassing the migration gate) is closed structurally by
//! the always-run pass above; the regression pin is
//! `test_v8_to_v9_adds_source_issue_via_safety_net` and the new
//! `evolve_to_handles_v6_to_current` test.

use rusqlite::{params, Connection, OptionalExtension, Result as SqlResult};

/// The schema version this build expects. Bumped per PR whenever a new
/// migration entry is added to [`all_column_specs`].
///
/// v34 — Autopilot Circuits ledger (spec #1205 / walking skeleton #1206):
/// three new tables (`autopilot_circuits`, `autopilot_circuit_runs`,
/// `autopilot_circuit_run_steps`). Whole tables need no column registry
/// entries — they follow the warm_worktrees precedent: inline
/// `CREATE TABLE IF NOT EXISTS` in `init()` for fresh DBs plus an
/// [`AlwaysStep`] safety net for DBs whose version was bumped past 34 by
/// a build that didn't yet contain the inline CREATE.
///
/// Issue #1356 flipped `autopilot_circuits.enabled` default from 1 to 0
/// (draft-first) in the inline CREATE / AlwaysStep DDL. No version bump:
/// existing v34 DBs keep their on-disk DEFAULT 1, and
/// `create_autopilot_circuit` writes `enabled = 0` explicitly so new
/// rows are disabled regardless. Existing enabled circuits are left
/// enabled.
///
/// v35 — Agent node hook/attention signal health (issue #1364): adds the
/// nullable `agent_nodes.signal_health` TEXT column (`ok` / `degraded` /
/// `unavailable`, NULL before first provisioning outcome or callback).
///
/// v36 — Circuit-run capacity contract (issue #1467): add the
/// `meshes.circuit_run_capacity INTEGER NOT NULL DEFAULT 2` column — the
/// mesh-level cap on concurrent *admitted circuit runs*, distinct from
/// the legacy `autopilot_concurrency_limit` (which remains the
/// legacy Autopilot agent-node cap). One slot per admitted run regardless of how
/// many agent nodes the blueprint fans out to; default 2 unlocks the
/// two-overlap PR-review acceptance criterion out of the box. Range
/// `1..=8` is enforced at the IPC boundary (`update_mesh_circuit_run_capacity`),
/// mirroring `autopilot_concurrency_limit`. No backfill — pre-v36 rows
/// read back as 2 via the `COALESCE(col, 2)` in
/// `mesh_columns_projection`.
///
/// v37 — Configurable Worktree Node directories (issue #1519): adds
/// `meshes.worktree_directory TEXT` (per-Mesh override, NULL/empty =
/// inherit) and `agent_nodes.worktree_path TEXT` (exact resolved dir
/// persisted at creation, NULL = legacy `<mesh>/.claude/worktrees/<name>`
/// fallback). No backfill — existing nodes keep resolving to their
/// original legacy location via the `None` fallback in
/// `env::node_working_path`, and future nodes store the effective dir.
/// v37 — Mutable circuit-run queue ordering: add
/// `autopilot_circuit_runs.queue_position`, backfilled from the run id so
/// existing FIFO order is preserved. New runs append within their mesh and
/// pending rows can swap positions through the queue controls.
/// The queue column is v38 because v37 is occupied by worktree-directory
/// configuration in the current schema.
///
/// v39 — Durable fresh-spawn generation anchor for historic session recovery
/// (issue #1555): adds nullable `agent_nodes.session_started_at`. This keeps
/// per-node lifecycle state with the node and lets recovery use one conditional
/// UPDATE without an app-settings EAV key or a correlated subquery.
///
/// v42 — Explicit circuit activity parentage: adds nullable
/// `autopilot_circuit_run_steps.parent_agent_node_id`. The circuit domain
/// resolves upstream agent relationships when a step is attached; the
/// persistence read path remains independent of blueprint JSON and step IDs.
/// v43 adds the durable node lifecycle lease table. Cleanup intent and
/// transient spawn/cleanup ownership no longer live in historical run JSON.
/// v44 adds the nullable saved spawn-configuration snapshot to agent nodes.
/// v45 adds nullable `circuit_run_history.source` / `.disposition` so every
/// causal-trace event names its provenance and what Buildmesh did with it
/// (issue #1909 / #1847).
///
/// v47 — Actionable blocked worktree cleanup (issue #2139). Adds the failure
/// bookkeeping to `pending_worktree_removals`: `attempt_count`,
/// `last_attempt_at`, `last_operation`, `last_error`, `retry_not_before`,
/// `notified_error` and `notified_at`. Existing rows read back as "never
/// attempted, nothing failed, no notification sent" via the COALESCE/NULL
/// defaults, so a queue row left by an older build behaves exactly as it did
/// before.
///
/// v48 — Acknowledged circuit-run attention: adds nullable
/// `autopilot_circuit_runs.attention_dismissed_at` (unix seconds). Attention
/// is *derived* from run state, review verdicts and step status, so a user who
/// has already handled a run by hand had no way to say so. A non-NULL value is
/// the user's acknowledgement that the remaining attention is understood; it
/// suppresses the attention filter/count/sort while leaving run state, steps and
/// verdicts as they were. NULL is the default and means "still outstanding";
/// nothing writes it back.
/// v51 — Bulky circuit-run context values move to their own table (issue
/// #2601). `autopilot_circuit_runs.context_json` carried full agent outputs
/// and evidence blobs (average 44 KB, largest 403 KB) and was rewritten as one
/// blob on every advance, so the run row overflowed its page, every advance
/// re-serialised tens to hundreds of kilobytes, and every query that inspected
/// the context had to parse all of it. The new `circuit_run_artifacts` table
/// holds the values above the split threshold, keyed by run, node and attempt;
/// the column keeps the decision-relevant half plus a digest of the bulky set
/// so the worker's freshness fence still sees a bulky change. Existing runs
/// are migrated once by the `EnsureCircuitRunArtifacts` step.
///
/// v52 — Circuit Run History observation dedupe (issue #2600): adds nullable
/// `circuit_run_history.detail_sha256`, the SHA-256 of the row's `detail`.
/// The same observation recorded twice is one fact, so the append path
/// declines to write a second observation with the same payload for the same
/// run/node/attempt/source. The hub had reached 1.95M history rows (~1 GB)
/// and a 1.58 GB write-ahead log because repeated observations were
/// appended verbatim.
pub(crate) const SCHEMA_VERSION: u32 = 59;

// ColumnSpec — one column the runner knows how to add and read back.

/// A column the runner adds (write side) and reads back (read side).
///
/// The `type_with_default` is the **ALTER-time** default — what SQLite
/// applied when the column was first introduced. If a later version
/// changed the default (e.g. `pre_spawn_pool_size`: v22 ALTER said
/// `DEFAULT 0`, v24 inline CREATE said `DEFAULT 1`), the ALTER-time
/// default is preserved here for the safety-net ALTER, and the v24
/// change is captured by the [`ONE_SHOT_BACKFILLS`] v24 entry + the
/// fresh-DB inline CREATE in `init()`. This split keeps the migration
/// history inspectable: each column's introduction point shows the
/// default that was live at the time.
///
/// The `read_default` is the `COALESCE(col, default)` the read
/// projection uses when the column is briefly missing — a pre-version
/// DB whose safety net hasn't yet run on the read path, or a unit
/// test fixture that constructs an older schema in-memory. The
/// COALESCE shields the read path from a missing-column error; the
/// safety-net ALTER makes the COALESCE a no-op on the next read.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ColumnSpec {
    /// Schema version that introduced this column. Used to gate the
    /// ALTER in the version-gated pass and to pin the regression test.
    pub version: u32,
    /// Target table (`meshes`, `agent_nodes`, `autopilot_runs`, etc.).
    pub table: &'static str,
    /// Column name.
    pub column: &'static str,
    /// Full `ADD COLUMN` type clause, e.g. `INTEGER NOT NULL DEFAULT 0`.
    /// See the struct-level doc above for the v24 default-flip pattern.
    pub type_with_default: &'static str,
    /// Read-side default (the COALESCE in `MESH_COLUMNS`). `Nullable`
    /// means the column is genuinely nullable and NULL is the right
    /// read shape — no COALESCE needed.
    pub read_default: ReadDefault,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum ReadDefault {
    /// No COALESCE; column is nullable, NULL is the right read shape
    /// (used for the few genuinely-nullable TEXT columns like
    /// `color`, `model`, `effort` whose read-side `None` is meaningful
    /// rather than a missing-column fallback).
    Nullable,
    /// `COALESCE(col, N)`. Used for INTEGER columns whose read path
    /// treats NULL and the sentinel default the same way.
    CoalesceInt(i64),
    /// `COALESCE(col, 'literal')`. Used for TEXT columns the read path
    /// normalizes via `parse_str` (`''` → `None`), so an empty default
    /// is indistinguishable from the "column missing" case at the
    /// consumer boundary.
    CoalesceText(&'static str),
}

// One-shot backfills + always-run data migrations.

/// A backfill that runs at most once per DB, gated on an
/// `app_settings` flag written **after** the SQL commits. The runner
/// writes the flag only after `execute()` returns `Ok`, so a crash
/// between the SQL and the flag write retries the SQL on next launch —
/// crash-safe per the `pool_default_backfill_v24` precedent.
///
/// `params` is bound if non-empty. Currently no entry uses it (every
/// one-shot is a single-statement UPDATE), but the binding path is in
/// place for future entries.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OneShotBackfill {
    pub version: u32,
    /// `app_settings` key written on success. Use a version-suffixed
    /// name so a future migration that wants to re-run with different
    /// logic doesn't collide with the original flag.
    pub flag: &'static str,
    /// Bound parameters for the SQL statement (currently always empty;
    /// see struct doc).
    pub params: &'static [&'static str],
    /// The SQL statement. Single statement — `execute` (not
    /// `execute_batch`) so a future migration that wants multiple
    /// statements can switch to `execute_batch` without a code change
    /// here.
    pub sql: &'static str,
}

/// Idempotent step the runner re-runs on every init. The migration
/// path runs these on first upgrade past their owning version; the
/// safety-net pass runs them every launch. Each variant maps to a
/// pure function — no state, no race window.
#[derive(Debug, Clone, Copy)]
pub(crate) enum AlwaysStep {
    /// Group historic automatic review continuations under their original Circuit.
    ConsolidateContinuedReviews,
    /// Re-apply the v19 Spawn Option composite-id rewrite (issue #575,
    /// first-class block). Idempotent (`WHERE provider NOT LIKE '%:%'`).
    RewriteAgentNodeProviderId,
    /// DROP TABLE IF EXISTS checkpoints (v12). The checkpoint feature
    /// was removed; the table is dead and must not linger.
    DropCheckpoints,
    /// Enforce the `meshes.circuit_run_capacity` 1..=8 invariant (issue
    /// #1467, ADR-0028). The IPC layer (`update_mesh_circuit_run_capacity`)
    /// clamps at `1..=8`, but a direct DB write (future service call,
    /// a hand-edited row, a buggy migration) could land an out-of-range
    /// value — SQLite can't retro-add a CHECK constraint via
    /// `ALTER TABLE ADD COLUMN`, so we model the invariant as a
    /// trigger on INSERT/UPDATE. **Idempotent via `DROP TRIGGER IF
    /// EXISTS` + `CREATE TRIGGER`**: rebuilds every pass so a partial
    /// install (drop succeeds but create fails) self-heals next
    /// launch. The trigger `RAISE(ABORT, …)` is what enforces the
    /// range — the same shape used by the `agent_node_provider_id`
    /// rewriter migration for forward-compatible rollouts.
    ///
    /// Pre-v36 DBs (no `meshes.circuit_run_capacity` column) skip the
    /// trigger install on first run; the column-walk runs once and the
    /// next pass adds the trigger. The trigger references the column
    /// by name (`NEW.circuit_run_capacity`), so the install after the
    /// column walk is the safe sequence.
    EnforceCircuitRunCapacityRange,
    /// Rehash pre-hashing cleartext coordinator tokens (issue #495).
    /// Idempotent: a SHA-256 hex is 64 chars, a raw token is 32, so
    /// the length distinguishes the two.
    HashCoordinatorTokens,
    /// Upgrade the original Issue Driven Autopilot graph shape once its
    /// persisted first-turn injections are no longer needed, and backfill
    /// the explicit OpenPr policy on stored review graphs.
    UpgradeIssueReviewFirstTurns,
    UpgradeIssueReviewVerdicts,
    UpgradeReviewContractPrompts,
    /// Remove the temporary per-node session-generation keys written by the
    /// pre-v39 recovery implementation after their values have been copied to
    /// `agent_nodes.session_started_at`.
    DropLegacySessionRecoveryKeys,
    /// Collapse duplicate built-in review preset rows left by pre-v40 builds,
    /// preserving their run history on the oldest row for each mesh.
    DeduplicateReviewPresets,
    /// Give the shared built-in a source-independent name on existing installs.
    NameReviewPresets,
    /// Materialise node lifecycle leases and import legacy cleanup intents.
    EnsureAgentNodeLifecycleLeases,
    /// Move stock review graphs (the built-in preset and issue-review
    /// circuits) to the publication flow: publish before review, one reviewer
    /// across rounds, and a squash-merge hand-off on approval. Existing runs
    /// are pinned to the graph they started with first.
    UpgradeReviewPublicationFlow,
    /// Give stock review graphs the merge hand-off that updates an
    /// out-of-date branch first, and the issue-review blueprint its verified
    /// merge: GitHub must confirm the squash-merge before the implementation
    /// agent is closed. Existing runs are pinned to the graph they started with.
    UpgradeMergeVerification,
    /// Remove the dead `completed` feedback route that the verdict upgrade used
    /// to leave beside the `working` one, then apply the publication-flow and
    /// merge-verification upgrades it had blocked (their flags were already
    /// recorded). Unfinished runs lose only that route from their pinned graph.
    RepairReviewFeedbackRoute,
    /// Drop the single-column indexes the composites superseded (issue #2410).
    /// `idx_autopilot_runs_mesh` (`mesh_id`) and `idx_warm_worktrees_mesh`
    /// (`mesh_id`) are leftmost prefixes of `idx_autopilot_runs_mesh_state`
    /// (`mesh_id, state`) and `idx_warm_worktrees_mesh_status_created`
    /// (`mesh_id, status, created_at`), so a `mesh_id`-only read seeks the
    /// composite either way and the pair only costs write amplification.
    ///
    /// No `SCHEMA_VERSION` bump: `DROP INDEX IF EXISTS` is idempotent and this
    /// pass runs on every launch, so a database that predates the removal
    /// drops the pair at its next start — the same shape as `DropCheckpoints`.
    /// `create_canonical_indexes_after_evolution` runs after this step and no
    /// longer declares either index, so nothing recreates them.
    DropSupersededSingleColumnIndexes,
    /// Create the `circuit_run_artifacts` side table and move the bulky half
    /// of every existing run's context into it (issue #2601).
    ///
    /// `autopilot_circuit_runs.context_json` carried full agent outputs and
    /// evidence blobs, and was rewritten as one blob on every advance. The
    /// side table holds the values above the split threshold; the column keeps
    /// the decision-relevant half plus a digest of the bulky set.
    ///
    /// The table creation is idempotent and runs on every launch. The
    /// backfill is guarded by an `app_settings` flag so a long-lived
    /// database does not re-parse every run's context on every start.
    EnsureCircuitRunArtifacts,
    EnsureAgentNodeUsage,
    EnsureMeshRoom,
    EnsureRelay,
}

// `pub(crate)` so the migration tests reset the exact flag a migration reads: a
// renamed flag would otherwise leave a test asserting against a row nothing
// writes or clears.
pub(crate) const REVIEW_PUBLICATION_FLOW_UPGRADE_FLAG: &str = "review_publication_flow_upgrade_v1";
pub(crate) const MERGE_VERIFICATION_UPGRADE_FLAG: &str = "merge_verification_upgrade_v1";
pub(crate) const REVIEW_FEEDBACK_ROUTE_REPAIR_FLAG: &str = "review_feedback_route_repair_v1";
pub(crate) const ISSUE_REVIEW_FIRST_TURN_UPGRADE_FLAG: &str = "issue_review_first_turn_upgrade_v2";
pub(crate) const ISSUE_REVIEW_VERDICT_UPGRADE_FLAG: &str = "issue_review_verdict_upgrade_v1";

pub(crate) const REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG: &str = "review_contract_prompt_upgrade_v1";
const REVIEW_CONTRACT_PROMPT_UPGRADE_COMPLETE: &str = "complete";
const REVIEW_CONTRACT_PROMPT_UPGRADE_DEFERRED: &str = "deferred";
const LEGACY_REVIEW_GRAPH_PREDICATE: &str = "c.graph_json LIKE '%Review the work of agent {{source.agent_id}}%' OR c.graph_json LIKE '%An independent reviewer requested changes to your work.%' OR c.graph_json LIKE '%review PR {{pr.number}} as%' OR c.graph_json LIKE '%Follow the feedback comments on PR #{{pr.number}}%' OR c.graph_json LIKE '%Do not make further changes. If a required check fails%' OR c.graph_json LIKE '%prefer update-branch over rebasing%'";
type ReviewContractCandidate = (Option<i64>, Option<String>, Option<i64>, bool);

// The registry.

/// Every column the schema ever grew, in projection-stable order.
///
/// **Iteration order pins the projection order for `meshes`** — see
/// [`mesh_columns_projection`] and `map_mesh_row` in `db/mod.rs`.
/// Reordering this slice reshuffles the positional `row.get(N)` reads
/// in `map_mesh_row`. Append-only on the right is the safe edit shape
/// (the in-test `column_specs_*` regressions pin this).
///
/// Each entry is grouped by table (meshes, agent_nodes,
/// autopilot_runs, coordinator_drive_prompts) and then by version
/// ascending within the table — so a single `WHERE version > ?` scan
/// on a version-gated upgrade hits the entries in the order SQLite
/// wants them (and never ALTERs a column before the table it depends
/// on is created).
pub(crate) fn all_column_specs() -> &'static [ColumnSpec] {
    SPECS
}

const SPECS: &[ColumnSpec] = &[
    // meshes
    // Initial CREATE columns (version 1 = always present on a fresh DB).
    // Kept here so the registry's mesh subset is the source of truth
    // for MESH_COLUMNS' order. The runner skips these on the
    // version-gated pass (any vN+1+ already has them) but they still
    // participate in the always-run pass, where the pragma check
    // makes them no-ops.
    ColumnSpec {
        version: 1,
        table: "meshes",
        column: "id",
        type_with_default: "INTEGER PRIMARY KEY AUTOINCREMENT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "meshes",
        column: "name",
        type_with_default: "TEXT NOT NULL",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "meshes",
        column: "path",
        type_with_default: "TEXT NOT NULL UNIQUE",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "meshes",
        column: "layout",
        type_with_default: "TEXT NOT NULL DEFAULT 'grid'",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "meshes",
        column: "position",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "meshes",
        column: "created_at",
        type_with_default: "TEXT NOT NULL DEFAULT (datetime('now'))",
        read_default: ReadDefault::Nullable,
    },
    // v8 — user-tunable columns (issue #456).
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "build_command",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "run_command",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "model",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "effort",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "use_worktree",
        type_with_default: "INTEGER NOT NULL DEFAULT 1",
        read_default: ReadDefault::CoalesceInt(1),
    },
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "worktree_mode",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "default_provider",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 8,
        table: "meshes",
        column: "base_ref",
        type_with_default: "TEXT NOT NULL DEFAULT 'origin/main'",
        read_default: ReadDefault::CoalesceText("origin/main"),
    },
    // v17 — Scratch Pad (issue #516). NOT NULL + DEFAULT '' so the
    // no-notes case is indistinguishable from the already-has-notes
    // case at the read boundary.
    ColumnSpec {
        version: 17,
        table: "meshes",
        column: "scratchpad",
        type_with_default: "TEXT NOT NULL DEFAULT ''",
        read_default: ReadDefault::Nullable,
    },
    // v18 — OS-level sandbox toggle (#497/#498). Off by default (0).
    ColumnSpec {
        version: 18,
        table: "meshes",
        column: "sandbox",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // v22 — pre-spawn pool target (issue #611). ALTER-time default
    // is 0 (feature off); v24 changed the inline CREATE default to 1
    // (ADR 0020, pool on by default). The flip is captured by the
    // ONE_SHOT_BACKFILLS v24 entry on the upgrade path; pre-v22 reads
    // via COALESCE(col, 0) — the ALTER-time default — which is the
    // correct "feature off" semantics for those DBs.
    ColumnSpec {
        version: 22,
        table: "meshes",
        column: "pre_spawn_pool_size",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // v25 — per-mesh accent colour (user-picked hex). Nullable.
    ColumnSpec {
        version: 25,
        table: "meshes",
        column: "color",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    // v26 — Autopilot Policy (issue #481).
    ColumnSpec {
        version: 26,
        table: "meshes",
        column: "autopilot_enabled",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    ColumnSpec {
        version: 26,
        table: "meshes",
        column: "autopilot_trigger_label",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 26,
        table: "meshes",
        column: "autopilot_concurrency_limit",
        type_with_default: "INTEGER NOT NULL DEFAULT 2",
        read_default: ReadDefault::CoalesceInt(2),
    },
    ColumnSpec {
        version: 26,
        table: "meshes",
        column: "autopilot_provider",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 26,
        table: "meshes",
        column: "autopilot_action_on_success",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    // v27 — per-context build/run commands (issue #802).
    ColumnSpec {
        version: 27,
        table: "meshes",
        column: "root_build_command",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 27,
        table: "meshes",
        column: "root_run_command",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    // v30 — Looping Autopilot config (wayfinder #990 / ticket #991).
    // autopilot_mode default 'issue_driven' matches the v29 behaviour
    // byte-for-byte so the upgrade is invisible to the existing
    // autopilot flow.
    ColumnSpec {
        version: 30,
        table: "meshes",
        column: "autopilot_mode",
        type_with_default: "TEXT NOT NULL DEFAULT 'issue_driven'",
        read_default: ReadDefault::CoalesceText("issue_driven"),
    },
    ColumnSpec {
        version: 30,
        table: "meshes",
        column: "loop_initial_prompt",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 30,
        table: "meshes",
        column: "loop_suffix_prompt",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 30,
        table: "meshes",
        column: "loop_max_iterations",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 30,
        table: "meshes",
        column: "loop_interval_seconds",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    ColumnSpec {
        version: 30,
        table: "meshes",
        column: "loop_consecutive_failures",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // v36 — Circuit-run capacity contract (issue #1467). Distinct from
    // `autopilot_concurrency_limit` (legacy Autopilot agent-node cap, line 296).
    // One unit = one admitted circuit run, regardless of how many agent
    // nodes that blueprint's run fans out to. Range `1..=8` validated at
    // the IPC boundary (`commands::mesh_properties::update_mesh_circuit_run_capacity`).
    // NOT NULL + default 2 keeps pre-v36 rows readable via
    // COALESCE(col, 2) (the `read_default` below) so the worker never sees
    // NULL when reading this column. The migration runner's column-walk
    // adds the column safely for upgrade paths; fresh-DB inlines inherit
    // the same DEFAULT through this registry entry.
    ColumnSpec {
        version: 36,
        table: "meshes",
        column: "circuit_run_capacity",
        type_with_default: "INTEGER NOT NULL DEFAULT 2",
        read_default: ReadDefault::CoalesceInt(2),
    },
    // v37 — Configurable Worktree Node directories (issue #1519).
    // Nullable TEXT; empty/absent reads back as `None` (inherit for
    // meshes, legacy fallback for nodes). No COALESCE — NULL is the
    // meaningful "not configured" shape.
    ColumnSpec {
        version: 37,
        table: "meshes",
        column: "worktree_directory",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 53,
        table: "meshes",
        column: "custom_commands",
        type_with_default: "TEXT NOT NULL DEFAULT '[]'",
        read_default: ReadDefault::CoalesceText("[]"),
    },
    ColumnSpec {
        version: 55,
        table: "meshes",
        column: "worktree_environment",
        type_with_default: "TEXT NOT NULL DEFAULT '{}'",
        read_default: ReadDefault::CoalesceText("{}"),
    },
    ColumnSpec {
        version: 56,
        table: "meshes",
        column: "setup_proposal",
        type_with_default: "TEXT NOT NULL DEFAULT ''",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 57,
        table: "meshes",
        column: "temporary",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    ColumnSpec {
        version: 58,
        table: "meshes",
        column: "reviewer_provider",
        type_with_default: "TEXT",
        read_default: ReadDefault::CoalesceText(""),
    },
    ColumnSpec {
        version: 59,
        table: "meshes",
        column: "discard_on_close",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // agent_nodes
    // Initial CREATE columns. No COALESCE in the projection (these
    // are read via `Option<i64>`/`Option<String>` directly — the
    // column's nullable storage IS the read-default).
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "id",
        type_with_default: "INTEGER PRIMARY KEY AUTOINCREMENT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "mesh_id",
        type_with_default: "INTEGER NOT NULL REFERENCES meshes(id)",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "name",
        type_with_default: "TEXT NOT NULL",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "path",
        type_with_default: "TEXT NOT NULL",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "branch",
        type_with_default: "TEXT NOT NULL DEFAULT 'main'",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "env",
        type_with_default: "TEXT NOT NULL DEFAULT 'windows'",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "provider",
        type_with_default: "TEXT NOT NULL DEFAULT 'anthropic'",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "status",
        type_with_default: "TEXT NOT NULL DEFAULT 'idle'",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "cli_session_id",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "worktree_name",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "agent_nodes",
        column: "created_at",
        type_with_default: "TEXT NOT NULL DEFAULT (datetime('now'))",
        read_default: ReadDefault::Nullable,
    },
    // v9 — issue spawn linkage.
    ColumnSpec {
        version: 9,
        table: "agent_nodes",
        column: "source_issue",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    // v11 — worktree toggle.
    ColumnSpec {
        version: 11,
        table: "agent_nodes",
        column: "use_worktree",
        type_with_default: "INTEGER NOT NULL DEFAULT 1",
        read_default: ReadDefault::Nullable,
    },
    // v13 — drag-to-reorder grid position.
    ColumnSpec {
        version: 13,
        table: "agent_nodes",
        column: "position",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::Nullable,
    },
    // v14 — status-changed-at (ADR-0008 spine). Nullable so the
    // backfill (`UPDATE ... SET status_changed_at = created_at`) can
    // run on pre-v14 rows without a non-constant default (SQLite
    // can't ALTER-add a non-constant default).
    ColumnSpec {
        version: 14,
        table: "agent_nodes",
        column: "status_changed_at",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    // v15 — PR-spawn linkage (issue #420).
    ColumnSpec {
        version: 15,
        table: "agent_nodes",
        column: "source_pr",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    // v16 — fork-PR metadata (issue #443) + pinned SHA (issue #444).
    ColumnSpec {
        version: 16,
        table: "agent_nodes",
        column: "head_repo_owner",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 16,
        table: "agent_nodes",
        column: "head_repo_clone_url",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 16,
        table: "agent_nodes",
        column: "source_pr_pinned_sha",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    // v29 — Pinned Grid view mode (wayfinder #982 / ticket #984).
    ColumnSpec {
        version: 29,
        table: "agent_nodes",
        column: "is_pinned",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::Nullable,
    },
    // v35 — Hook/attention signal health (issue #1364 §3). Layered nullable
    // TEXT column: `ok` / `degraded` / `unavailable`, or NULL before the
    // first provisioning outcome or callback. Never a status — the node
    // lifecycle status stays the primary state, this field explains whether
    // the harness's lifecycle signals can be trusted.
    ColumnSpec {
        version: 35,
        table: "agent_nodes",
        column: "signal_health",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    // v37 — Exact resolved Worktree Node dir persisted at creation
    // (issue #1519). NULL = legacy `<mesh>/.claude/worktrees/<name>`
    // fallback (pre-#1519 rows + Root Nodes).
    ColumnSpec {
        version: 37,
        table: "agent_nodes",
        column: "worktree_path",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    // v39 — Fresh-spawn generation anchor used by historic session recovery.
    // NULL means the node predates this field or has never been deliberately
    // reset to a fresh conversation.
    ColumnSpec {
        version: 39,
        table: "agent_nodes",
        column: "session_started_at",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    // v44 — immutable saved spawn configuration snapshot used by the node.
    ColumnSpec {
        version: 44,
        table: "agent_nodes",
        column: "spawn_configuration",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 46,
        table: "agent_nodes",
        column: "lifecycle_snapshot",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 49,
        table: "agent_nodes",
        column: "project_scope",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 55,
        table: "agent_nodes",
        column: "worktree_slot",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 55,
        table: "agent_nodes",
        column: "worktree_setup_pending",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // pending_worktree_removals
    // v47 — blocked cleanup is persisted, backed off, and suppressed instead of
    // warned about on every drain (issue #2139). `attempt_count` /
    // `last_attempt_at` / `last_operation` / `last_error` are the evidence the
    // UI shows; `retry_not_before` is the backoff deadline the drain honours;
    // `notified_error` is the blocker signature the user was last told about,
    // so an unchanged blocker warns once rather than every drain.
    ColumnSpec {
        version: 47,
        table: "pending_worktree_removals",
        column: "attempt_count",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    ColumnSpec {
        version: 47,
        table: "pending_worktree_removals",
        column: "last_attempt_at",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    ColumnSpec {
        version: 47,
        table: "pending_worktree_removals",
        column: "last_operation",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 47,
        table: "pending_worktree_removals",
        column: "last_error",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 47,
        table: "pending_worktree_removals",
        column: "retry_not_before",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    ColumnSpec {
        version: 47,
        table: "pending_worktree_removals",
        column: "notified_error",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 47,
        table: "pending_worktree_removals",
        column: "notified_at",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // autopilot_runs
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "node_id",
        type_with_default: "INTEGER PRIMARY KEY REFERENCES agent_nodes(id) ON DELETE CASCADE",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "mesh_id",
        type_with_default: "INTEGER NOT NULL",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "issue_number",
        type_with_default: "INTEGER NOT NULL",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "state",
        type_with_default: "TEXT NOT NULL DEFAULT 'implementing'",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "attempts",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "pr_number",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "pr_url",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "created_at",
        type_with_default: "TEXT NOT NULL DEFAULT (datetime('now'))",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "autopilot_runs",
        column: "updated_at",
        type_with_default: "TEXT NOT NULL DEFAULT (datetime('now'))",
        read_default: ReadDefault::Nullable,
    },
    // v31 — Looping Autopilot iteration marker (ticket #992). NULL
    // for issue-driven runs (the pre-v31 default; preserves every
    // existing row).
    ColumnSpec {
        version: 31,
        table: "autopilot_runs",
        column: "loop_iteration",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    // autopilot_circuits
    // v40 - built-in review preset rows are durable execution templates,
    // but are not user-authored blueprints and stay hidden from the editor.
    ColumnSpec {
        version: 40,
        table: "autopilot_circuits",
        column: "is_preset",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // autopilot_circuit_runs
    // v38: global per-mesh Circuit Run queue order. Kept off the run wire
    // model: the queue DTO exposes a 1-based rank instead of this storage key.
    ColumnSpec {
        version: 38,
        table: "autopilot_circuit_runs",
        column: "queue_position",
        type_with_default: "INTEGER NOT NULL DEFAULT 0",
        read_default: ReadDefault::CoalesceInt(0),
    },
    // v41 - relational source binding for title-bar-launched runs.
    ColumnSpec {
        version: 41,
        table: "autopilot_circuit_runs",
        column: "source_agent_node_id",
        type_with_default: "INTEGER REFERENCES agent_nodes(id) ON DELETE SET NULL",
        read_default: ReadDefault::Nullable,
    },
    // v48: the user's acknowledgement that a derived-attention run needs
    // nothing further. Genuinely nullable — NULL *is* "still needs
    // attention", so there is no COALESCE fallback that would invent one.
    // Sits after v41 because the registry must stay ascending within a table.
    ColumnSpec {
        version: 48,
        table: "autopilot_circuit_runs",
        column: "attention_dismissed_at",
        type_with_default: "INTEGER",
        read_default: ReadDefault::Nullable,
    },
    // v42 - durable presentation relationship for related circuit agents.
    // The worker derives this from the circuit graph once, at step attach
    // time; reads never inspect graph JSON or infer step names.
    ColumnSpec {
        version: 42,
        table: "autopilot_circuit_run_steps",
        column: "parent_agent_node_id",
        type_with_default: "INTEGER REFERENCES agent_nodes(id) ON DELETE SET NULL",
        read_default: ReadDefault::Nullable,
    },
    // v45 - Circuit Run History provenance/disposition (issue #1909 / #1847).
    // Each event names the source that produced it and the disposition
    // Buildmesh recorded, so waits, capacity waits, configuration pins and
    // recovery are diagnosable uniformly. Nullable: pre-v45 rows carry
    // neither and must keep reading.
    ColumnSpec {
        version: 45,
        table: "circuit_run_history",
        column: "source",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 45,
        table: "circuit_run_history",
        column: "disposition",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    // v52 - content hash of `detail` (issue #2600). The append path dedupes
    // observations on this hash, so a repeated observation does not grow
    // `circuit_run_history` (the hub reached 1.95M rows / ~1 GB that
    // way). Nullable: pre-v52 rows carry no hash until the compaction sweep
    // backfills one, and a row without a hash sits outside the dedupe.
    ColumnSpec {
        version: 52,
        table: "circuit_run_history",
        column: "detail_sha256",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
    // coordinator_drive_prompts
    ColumnSpec {
        version: 1,
        table: "coordinator_drive_prompts",
        column: "node_id",
        type_with_default: "INTEGER NOT NULL",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "coordinator_drive_prompts",
        column: "idempotency_key",
        type_with_default: "TEXT NOT NULL",
        read_default: ReadDefault::Nullable,
    },
    // `verdict` was NOT NULL → DEFAULT '' in v32; that loosening does
    // not need a separate spec (no existing row violates a DEFAULT).
    ColumnSpec {
        version: 1,
        table: "coordinator_drive_prompts",
        column: "verdict",
        type_with_default: "TEXT NOT NULL DEFAULT ''",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 1,
        table: "coordinator_drive_prompts",
        column: "created_at",
        type_with_default: "TEXT NOT NULL DEFAULT (datetime('now'))",
        read_default: ReadDefault::Nullable,
    },
    // v32 — Coordinator drive idempotency hardening (issue #750).
    ColumnSpec {
        version: 32,
        table: "coordinator_drive_prompts",
        column: "status",
        type_with_default: "TEXT NOT NULL DEFAULT 'pending'",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 32,
        table: "coordinator_drive_prompts",
        column: "claimed_at",
        type_with_default: "TEXT NOT NULL DEFAULT (datetime('now'))",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 32,
        table: "coordinator_drive_prompts",
        column: "prompt_hash",
        type_with_default: "TEXT NOT NULL DEFAULT ''",
        read_default: ReadDefault::Nullable,
    },
    ColumnSpec {
        version: 55,
        table: "warm_worktrees",
        column: "setup_fingerprint",
        type_with_default: "TEXT",
        read_default: ReadDefault::Nullable,
    },
];

/// One-shot backfills the runner runs in the version-gated pass.
/// Crash-safe: the `flag` is written to `app_settings` only AFTER
/// the SQL commits, so a crash between the SQL and the flag write
/// retries next launch.
const ONE_SHOT_BACKFILLS: &[OneShotBackfill] = &[
    // v13 — per-mesh position backfill. The v13 column add sets
    // every pre-v13 row's `position` to 0 (the column DEFAULT), which
    // would clobber the order users already had via `created_at ASC`
    // (lists previously sorted purely by creation time). This
    // backfill reassigns each row's `position` to its 0-based rank
    // by `created_at` WITHIN its own mesh, so a pre-v13 mesh keeps
    // the order it already rendered in. Ties broken by `id` for
    // determinism. Gated on its own `app_settings` flag — runs once
    // per DB; re-running would re-rank nodes a user may have
    // intentionally re-ordered via drag-to-reorder (issue #65).
    OneShotBackfill {
        version: 13,
        flag: "agent_node_position_backfill_v13",
        params: &[],
        sql: "UPDATE agent_nodes SET position = (SELECT COUNT(*) FROM agent_nodes AS earlier WHERE earlier.mesh_id = agent_nodes.mesh_id AND (earlier.created_at < agent_nodes.created_at OR (earlier.created_at = agent_nodes.created_at AND earlier.id < agent_nodes.id)))",
    },
    // v14 — `status_changed_at` backfill. The v14 column add leaves
    // pre-v14 rows with NULL `status_changed_at`; SQLite forbids a
    // non-constant default on `ALTER TABLE ADD COLUMN`, hence the
    // add-then-backfill two-step. The coordinator digest reads
    // `status_changed_at` for `last_activity`; a NULL there renders
    // as "never active", which is wrong for a pre-v14 row that's
    // been doing real work. Backfill from `created_at` so a pre-v14
    // node reports a sane (if coarse) activity time.
    OneShotBackfill {
        version: 14,
        flag: "agent_node_status_changed_at_backfill_v14",
        params: &[],
        sql: "UPDATE agent_nodes SET status_changed_at = created_at \
              WHERE status_changed_at IS NULL",
    },
    // v24 — flip worktree-enabled meshes from the v22 ALTER-time
    // default (`pre_spawn_pool_size = 0`) to the new ADR 0020 default
    // (1). Gated on its own `app_settings` flag (NOT the
    // `schema_version` bump) so the flip survives a crash mid-init and
    // is never re-applied once the user has explicitly set the value
    // back to 0. Mirrors the pre-#249 `ensure_pool_default_backfill`
    // precedent.
    OneShotBackfill {
        version: 24,
        flag: "pool_default_backfill_v24",
        params: &[],
        sql: "UPDATE meshes \
              SET pre_spawn_pool_size = 1 \
              WHERE COALESCE(pre_spawn_pool_size, 0) = 0 \
                AND COALESCE(use_worktree, 1) = 1",
    },
    OneShotBackfill {
        version: 38,
        flag: "circuit_run_queue_position_backfill_v38",
        params: &[],
        sql: "UPDATE autopilot_circuit_runs SET queue_position = id WHERE queue_position = 0",
    },
    // v39 — migrate the short-lived pre-release app-settings generation keys
    // into the node row before the cleanup AlwaysStep removes them.
    OneShotBackfill {
        version: 39,
        flag: "agent_node_session_started_at_backfill_v39",
        params: &[],
        sql: "UPDATE agent_nodes SET session_started_at = (SELECT CAST(value AS INTEGER) FROM app_settings WHERE key = 'session_started_at:' || agent_nodes.id) WHERE session_started_at IS NULL AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'session_started_at:' || agent_nodes.id)",
    },
    OneShotBackfill {
        version: 40,
        flag: "circuit_review_presets_v40",
        params: &[],
        sql: "UPDATE autopilot_circuits SET is_preset = 1 WHERE description = 'Review an existing agent and return findings until approved' AND name LIKE 'Review agent %'",
    },
    // v41 - hydrate the relational source binding for runs created by the
    // pre-v41 implementation. JSON remains the migration-only compatibility
    // source; ownership queries and cancellation use the indexed column.
    OneShotBackfill {
        version: 41,
        flag: "circuit_run_source_agent_v41",
        params: &[],
        sql: "UPDATE autopilot_circuit_runs SET source_agent_node_id = CAST(json_extract(context_json, '$.\"source.agent_id\"') AS INTEGER) WHERE source_agent_node_id IS NULL AND json_valid(context_json) AND json_extract(context_json, '$.\"source.agent_id\"') IS NOT NULL AND EXISTS (SELECT 1 FROM agent_nodes WHERE agent_nodes.id = CAST(json_extract(autopilot_circuit_runs.context_json, '$.\"source.agent_id\"') AS INTEGER))",
    },
];

/// Always-run idempotent steps. See [`AlwaysStep`].
const ALWAYS_STEPS: &[AlwaysStep] = &[
    AlwaysStep::DropCheckpoints,
    AlwaysStep::UpgradeIssueReviewFirstTurns,
    AlwaysStep::UpgradeIssueReviewVerdicts,
    AlwaysStep::UpgradeReviewContractPrompts,
    AlwaysStep::RewriteAgentNodeProviderId,
    AlwaysStep::HashCoordinatorTokens,
    AlwaysStep::EnforceCircuitRunCapacityRange,
    AlwaysStep::DropLegacySessionRecoveryKeys,
    AlwaysStep::DeduplicateReviewPresets,
    AlwaysStep::NameReviewPresets,
    AlwaysStep::ConsolidateContinuedReviews,
    AlwaysStep::EnsureAgentNodeLifecycleLeases,
    AlwaysStep::UpgradeReviewPublicationFlow,
    AlwaysStep::UpgradeMergeVerification,
    AlwaysStep::RepairReviewFeedbackRoute,
    AlwaysStep::DropSupersededSingleColumnIndexes,
    AlwaysStep::EnsureCircuitRunArtifacts,
    AlwaysStep::EnsureAgentNodeUsage,
    AlwaysStep::EnsureMeshRoom,
    AlwaysStep::EnsureRelay,
];

// The runner: evolve_to.

/// Probe `schema_version` from `app_settings`. Returns `0` for a fresh
/// DB (no row) or a malformed value (`parse` failure → `0` so the
/// runner falls into the "upgrade everything" path, which is safe —
/// every ALTER has the `pragma_table_info` skip).
///
/// Self-sufficient: ensures `app_settings` exists before reading
/// (test fixtures and unit tests pass in an in-memory connection
/// without the production `init()` preamble). Production callers
/// still create `app_settings` first in `init()` for the documented
/// order, but a missing table here is no longer an error — we treat
/// it as `schema_version = 0` and let the runner do its work.
pub(crate) fn current_version(conn: &Connection) -> i32 {
    // Ensure the table exists; no-op if it already does.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
         );",
    )
    .ok();
    conn.query_row(
        "SELECT value FROM app_settings WHERE key = 'schema_version'",
        [],
        |row| row.get::<_, String>(0).map(|v| v.parse().unwrap_or(0)),
    )
    .unwrap_or(0)
}

fn bump_version(conn: &Connection, target: u32) -> SqlResult<()> {
    conn.execute(
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_version', ?1)",
        params![target.to_string()],
    )?;
    Ok(())
}

/// The single public entry point for schema evolution (issue #249).
///
/// Owns:
/// - the version-by-version migration steps (column adds, one-shot
///   backfills),
/// - the read-side `COALESCE` defaults (via [`mesh_columns_projection`]),
/// - the `schema_version` probe + bump,
/// - the post-migration verification (always-run idempotent safety nets).
///
/// A new column becomes "add a [`ColumnSpec`] entry to
/// [`all_column_specs`]" — one place, not three.
pub(crate) fn evolve_to(target_version: u32, conn: &Connection) -> SqlResult<()> {
    crate::db::ensure_baseline_tables(conn)?;
    let v = current_version(conn);
    if v < target_version as i32 {
        tracing::info!(
            "evolve_to: migrating database from version {} to {}",
            v,
            target_version
        );

        // Version-gated pass — columns FIRST, then backfills.
        //
        // We add ALL columns whose version is > v (idempotent — the
        // pragma_table_info skip makes the `version > v` gate
        // unnecessary, but it's preserved for ordering and to make
        // the trace log explicit). The critical detail is that the
        // full column walk runs BEFORE the backfills: a backfill that
        // references a column from an earlier version (e.g. the v24
        // `pool_default_backfill_v24` references the v22
        // `pre_spawn_pool_size` column) needs the column in place.
        // A naive `if (col.version as i32) > v` gate would skip the
        // v22 column when upgrading from v23 — the backfill then
        // trips `no such column`.
        //
        // The always-run pass below re-walks the registry. With the
        // version-gated pass having added everything it knows about,
        // the always-run pass is a no-op for healthy DBs and a
        // catch-up for DBs that bypassed the version gate (the
        // v8→v9 `source_issue` bug class — see
        // `db::tests::test_v8_to_v9_adds_source_issue_via_safety_net`).
        for col in all_column_specs() {
            add_column_if_missing(conn, col)?;
        }
        // Version-gated pass — one-shot backfills.
        for backfill in ONE_SHOT_BACKFILLS {
            if (backfill.version as i32) > v {
                run_one_shot(conn, backfill)?;
            }
        }
        bump_version(conn, target_version)?;
    }

    // Always-run pass — column adds (idempotent safety net). Re-runs
    // the entire registry: the `pragma_table_info` check makes the
    // loop a no-op on already-present columns, but it WILL pick up
    // any column a build skipped when it bumped `schema_version` past
    // N without yet containing the inline ALTER.
    for col in all_column_specs() {
        add_column_if_missing(conn, col)?;
    }
    // Always-run pass — idempotent data migrations.
    for step in ALWAYS_STEPS {
        run_always(conn, *step)?;
    }
    crate::db::create_canonical_indexes_after_evolution(conn)?;
    Ok(())
}

// Step implementations.

fn add_column_if_missing(conn: &Connection, col: &ColumnSpec) -> SqlResult<()> {
    if !table_present(conn, col.table)? {
        return Ok(());
    }
    if column_present(conn, col.table, col.column)? {
        return Ok(());
    }
    let sql = format!(
        "ALTER TABLE {} ADD COLUMN {} {}",
        col.table, col.column, col.type_with_default
    );
    conn.execute(&sql, [])?;
    tracing::warn!(
        "evolve_to: added missing column {}.{} (version {})",
        col.table,
        col.column,
        col.version
    );
    Ok(())
}

fn run_one_shot(conn: &Connection, backfill: &OneShotBackfill) -> SqlResult<()> {
    let done: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
            params![backfill.flag],
            |row| row.get::<_, i64>(0).map(|c| c > 0),
        )
        .unwrap_or(false);
    if done {
        return Ok(());
    }
    // Table-exists guard mirrors the column registry's `add_column_if_missing`:
    // a backfill that targets a not-yet-created table is a no-op
    // (the column-walk pass will have added any missing columns by
    // the time the backfill runs, but a v0-DB that lacks the table
    // entirely is outside this backfill's purview — it belongs to
    // a separate `CREATE TABLE IF NOT EXISTS` step in the inline
    // `init()` or the AlwaysStep registry).
    //
    // Heuristic: inspect the SQL for the first `meshes` / `agent_nodes`
    // / `autopilot_runs` / `coordinator_drive_prompts` / `app_settings`
    // reference and bail if the table doesn't exist. Simpler and
    // more robust than parsing: extract the first `FROM <name>` or
    // `INTO <name>` or `UPDATE <name>` token. Every existing backfill
    // targets exactly one table, so the heuristic is sufficient.
    if let Some(table) = backfill_target_table(backfill.sql) {
        if !table_present(conn, table)? {
            tracing::info!(
                "evolve_to: skipping backfill (v{}) — table '{}' not present",
                backfill.version,
                table
            );
            // Mark the flag as done so we don't retry the heuristic
            // on every launch.
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, '1')",
                params![backfill.flag],
            )?;
            return Ok(());
        }
    }
    let updated = if backfill.params.is_empty() {
        conn.execute(backfill.sql, [])?
    } else {
        // Currently unused — every one-shot takes no params. The
        // path is here so a future migration that needs a bound
        // value can opt in by populating `OneShotBackfill::params`.
        // A future implementation will need to handle the
        // blanket-impl coercion `&str` → `&dyn ToSql` correctly —
        // left for the migration that needs it.
        return Err(rusqlite::Error::InvalidQuery);
    };
    if updated > 0 {
        tracing::info!(
            "evolve_to: one-shot backfill (v{}) updated {} row(s)",
            backfill.version,
            updated
        );
    }
    conn.execute(
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, '1')",
        params![backfill.flag],
    )?;
    Ok(())
}

fn run_always(conn: &Connection, step: AlwaysStep) -> SqlResult<()> {
    match step {
        AlwaysStep::ConsolidateContinuedReviews => {
            if !table_present(conn, "autopilot_circuits")?
                || !table_present(conn, "autopilot_circuit_runs")?
            {
                return Ok(());
            }
            let tx = conn.unchecked_transaction()?;
            let candidates: Vec<(i64, i64, String)> = {
                let mut stmt = tx.prepare(
                    "SELECT r.id,r.circuit_id,r.context_json FROM autopilot_circuit_runs r
                     JOIN autopilot_circuits c ON c.id=r.circuit_id
                     WHERE c.name='Continued review' AND c.description='Continue a failed review on its retained worktree'"
                )?;
                let rows = stmt
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<SqlResult<_>>()?;
                rows
            };
            for (run_id, old_circuit_id, context_json) in candidates {
                let mut parent = serde_json::from_str::<serde_json::Value>(&context_json)
                    .ok()
                    .and_then(|context| {
                        context
                            .get("recovery.from_run_id")?
                            .as_str()?
                            .parse::<i64>()
                            .ok()
                    });
                let mut visited = std::collections::HashSet::from([run_id]);
                let mut original = None;
                while let Some(parent_id) = parent {
                    if !visited.insert(parent_id) {
                        break;
                    }
                    let ancestor: Option<(i64, String)> = tx.query_row(
                        "SELECT circuit_id,context_json FROM autopilot_circuit_runs WHERE id=?1",
                        [parent_id], |row| Ok((row.get(0)?, row.get(1)?))
                    ).optional()?;
                    let Some((circuit_id, ancestor_context)) = ancestor else {
                        break;
                    };
                    parent = serde_json::from_str::<serde_json::Value>(&ancestor_context)
                        .ok()
                        .and_then(|context| {
                            context
                                .get("recovery.from_run_id")?
                                .as_str()?
                                .parse::<i64>()
                                .ok()
                        });
                    if parent.is_none() {
                        original = Some(circuit_id);
                    }
                }
                let Some(original_circuit_id) = original.filter(|id| *id != old_circuit_id) else {
                    continue;
                };
                let name: Option<String> = tx
                    .query_row(
                        "SELECT name FROM autopilot_circuits WHERE id=?1",
                        [original_circuit_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                let Some(name) = name else {
                    continue;
                };
                let mut context: serde_json::Value =
                    serde_json::from_str(&context_json).unwrap_or_default();
                context["circuit.id"] = original_circuit_id.to_string().into();
                context["circuit.name"] = name.into();
                tx.execute(
                    "UPDATE autopilot_circuit_runs SET circuit_id=?2,context_json=?3 WHERE id=?1",
                    params![run_id, original_circuit_id, context.to_string()],
                )?;
            }
            tx.execute(
                "DELETE FROM autopilot_circuits WHERE name='Continued review'
                 AND description='Continue a failed review on its retained worktree'
                 AND NOT EXISTS (SELECT 1 FROM autopilot_circuit_runs r WHERE r.circuit_id=autopilot_circuits.id)", []
            )?;
            tx.commit()?;
        }
        AlwaysStep::DropCheckpoints => {
            // v12 — checkpoint feature was removed; the table is dead.
            // `DROP TABLE IF EXISTS` is fully idempotent. The runner
            // calls this every launch so a v6+ DB whose schema_version
            // was bumped past 12 without the inline DROP eventually
            // loses the table too.
            conn.execute("DROP TABLE IF EXISTS checkpoints", [])?;
        }
        AlwaysStep::RewriteAgentNodeProviderId => {
            // v19 — Spawn Option composite-id rewrite (issue #575).
            // First-class block: hardcoded SQL for the one provider
            // still needing the rewrite (`minimax`). The custom-
            // account block needs the live `Vec<ProviderAccount>` and
            // is called separately from `lib.rs::setup` (see
            // `db::ensure_agent_node_provider_id_custom_accounts_migrated`).
            // Idempotent — the `WHERE provider NOT LIKE '%:%'` guard
            // skips already-migrated rows.
            let table_exists = table_present(conn, "agent_nodes")?;
            if table_exists {
                let rows = conn.execute(
                    "UPDATE agent_nodes \
                        SET provider = 'claude:' || provider \
                      WHERE provider = 'minimax'",
                    [],
                )?;
                if rows > 0 {
                    tracing::info!(
                        "evolve_to: rewrote {} agent_nodes from minimax bare id (v19)",
                        rows
                    );
                }
            }
        }
        AlwaysStep::HashCoordinatorTokens => {
            // Issue #495 — rehash pre-hashing cleartext coordinator
            // tokens. The raw token the user already holds keeps
            // validating because the validator hashes incoming tokens
            // and compares against the stored hash. Idempotent: a
            // SHA-256 hex is 64 chars, a raw token is 32.
            for key in [
                crate::db::COORDINATOR_READ_TOKEN_KEY,
                crate::db::COORDINATOR_DRIVE_TOKEN_KEY,
            ] {
                let value: Option<String> = conn
                    .query_row(
                        "SELECT value FROM app_settings WHERE key = ?1",
                        params![key],
                        |row| row.get(0),
                    )
                    .ok();
                if let Some(raw) = value {
                    if raw.len() == 32 {
                        conn.execute(
                            "UPDATE app_settings SET value = ?2 WHERE key = ?1",
                            params![key, crate::db::hash_token(&raw)],
                        )?;
                        tracing::warn!("evolve_to: rehashed cleartext {}", key);
                    }
                }
            }
        }
        AlwaysStep::EnforceCircuitRunCapacityRange => {
            // v36 — Defense-in-depth bound check on `meshes.circuit_run_capacity`.
            // The IPC layer (`commands::mesh_properties::update_mesh_circuit_run_capacity`)
            // clamps at `1..=8`, but a direct DB write (future service, hand
            // edit, a buggy migration) could land an out-of-range value.
            // SQLite cannot retro-add a CHECK constraint via
            // `ALTER TABLE ADD COLUMN`, so we install a trigger instead.
            // Idempotent via `DROP TRIGGER IF EXISTS` + `CREATE TRIGGER` —
            // rebuilds every launch so a partial install self-heals.
            //
            // Skip if the column doesn't exist yet (pre-v36 DBs whose
            // schema_version hasn't been bumped past 36 — the trigger
            // would error on the column reference and would be a no-op
            // for that DB until the next column-walk adds it).
            let column_present: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info('meshes') \
                     WHERE name = 'circuit_run_capacity'",
                    [],
                    |row| row.get(0),
                )
                .unwrap_or(false);
            if !column_present {
                // The column walk runs before this AlwaysStep on first
                // launch; on second pass the column is present and the
                // trigger installs. Both passes are idempotent.
                return Ok(());
            }
            conn.execute(
                "DROP TRIGGER IF EXISTS meshes_circuit_run_capacity_range",
                [],
            )?;
            conn.execute(
                "CREATE TRIGGER meshes_circuit_run_capacity_range \
                 BEFORE INSERT ON meshes \
                 FOR EACH ROW \
                 WHEN NEW.circuit_run_capacity IS NOT NULL \
                    AND (NEW.circuit_run_capacity < 1 OR NEW.circuit_run_capacity > 8) \
                 BEGIN \
                     SELECT RAISE(ABORT, 'meshes.circuit_run_capacity must be in 1..=8'); \
                 END;",
                [],
            )?;
            conn.execute(
                "DROP TRIGGER IF EXISTS meshes_circuit_run_capacity_range_update",
                [],
            )?;
            conn.execute(
                "CREATE TRIGGER meshes_circuit_run_capacity_range_update \
                 BEFORE UPDATE ON meshes \
                 FOR EACH ROW \
                 WHEN NEW.circuit_run_capacity IS NOT NULL \
                    AND NEW.circuit_run_capacity != OLD.circuit_run_capacity \
                    AND (NEW.circuit_run_capacity < 1 OR NEW.circuit_run_capacity > 8) \
                 BEGIN \
                     SELECT RAISE(ABORT, 'meshes.circuit_run_capacity must be in 1..=8'); \
                 END;",
                [],
            )?;
        }
        AlwaysStep::DropLegacySessionRecoveryKeys => {
            // v39 — cleanup for the pre-release implementation that stored a
            // node's generation as `session_started_at:<id>` in app_settings.
            // The one-shot backfill above runs first on an upgrade, and this
            // idempotent delete prevents stale keys from surviving a later
            // node deletion or a partial upgrade.
            conn.execute(
                "DELETE FROM app_settings WHERE key LIKE 'session_started_at:%'",
                [],
            )?;
        }
        AlwaysStep::DeduplicateReviewPresets => {
            // Pre-v40 builds inserted one review blueprint per click. Keep
            // the oldest row per mesh as the canonical execution template,
            // move any existing run history to it, then remove the duplicate
            // rows. This is deliberately an always-run step: it is harmless
            // after the first cleanup and also repairs a partially completed
            // upgrade without another schema bump.
            if !table_present(conn, "autopilot_circuits")?
                || !table_present(conn, "autopilot_circuit_runs")?
            {
                return Ok(());
            }
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "UPDATE autopilot_circuit_runs
                 SET circuit_id = (
                     SELECT MIN(canonical.id)
                     FROM autopilot_circuits canonical
                     WHERE canonical.mesh_id = (
                         SELECT duplicate.mesh_id
                         FROM autopilot_circuits duplicate
                         WHERE duplicate.id = autopilot_circuit_runs.circuit_id
                     )
                       AND canonical.is_preset = 1
                 )
                 WHERE circuit_id IN (
                     SELECT duplicate.id
                     FROM autopilot_circuits duplicate
                     WHERE duplicate.is_preset = 1
                       AND duplicate.id <> (
                           SELECT MIN(canonical.id)
                           FROM autopilot_circuits canonical
                           WHERE canonical.mesh_id = duplicate.mesh_id
                             AND canonical.is_preset = 1
                       )
                 )",
                [],
            )?;
            tx.execute(
                "DELETE FROM autopilot_circuits
                 WHERE is_preset = 1
                   AND id NOT IN (
                       SELECT MIN(id)
                       FROM autopilot_circuits
                       WHERE is_preset = 1
                       GROUP BY mesh_id
                   )",
                [],
            )?;
            tx.commit()?;
        }
        AlwaysStep::NameReviewPresets => {
            conn.execute(
                "UPDATE autopilot_circuits SET name='Agent review'
                 WHERE is_preset=1 AND name<>'Agent review'",
                [],
            )?;
        }
        AlwaysStep::EnsureAgentNodeLifecycleLeases => {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS agent_node_lifecycle_leases (
                    node_id INTEGER PRIMARY KEY REFERENCES agent_nodes(id) ON DELETE CASCADE,
                    cleanup_requested INTEGER NOT NULL DEFAULT 0,
                    cleanup_generation TEXT,
                    cleanup_expires_at INTEGER,
                    spawn_generation TEXT,
                    spawn_expires_at INTEGER,
                    retired INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
                );",
            )?;
            // Pre-v43 builds stored only the durable cleanup intent in a
            // terminal run's context. Import that intent once; lease tokens
            // themselves were transient and are intentionally discarded.
            if table_present(conn, "autopilot_circuit_runs")?
                && table_present(conn, "autopilot_circuit_run_steps")?
            {
                conn.execute(
                    "INSERT OR IGNORE INTO agent_node_lifecycle_leases (node_id, cleanup_requested)
                     SELECT DISTINCT s.agent_node_id, 1
                     FROM autopilot_circuit_runs r
                     JOIN autopilot_circuit_run_steps s ON s.run_id = r.id
                     JOIN agent_nodes a ON a.id = s.agent_node_id
                     WHERE s.agent_node_id IS NOT NULL
                       AND a.status != 'archived'
                       AND s.agent_node_id IS NOT r.source_agent_node_id
                       AND json_extract(CASE WHEN json_valid(r.context_json) THEN r.context_json ELSE '{}' END, '$.\"cleanup.pending\"') = '1'",
                    [],
                )?;
            }
        }
        AlwaysStep::UpgradeReviewContractPrompts => {
            if !table_present(conn, "autopilot_circuits")?
                || !table_present(conn, "autopilot_circuit_runs")?
            {
                return Ok(());
            }
            let migration_state: Option<String> = conn
                .query_row(
                    "SELECT value FROM app_settings WHERE key = ?1",
                    params![REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG],
                    |row| row.get(0),
                )
                .ok();
            if migration_state.as_deref() == Some(REVIEW_CONTRACT_PROMPT_UPGRADE_COMPLETE) {
                // Keep the durable gate cheap without making it blind to a legacy graph
                // imported after the original scan. The EXISTS probe avoids deserializing
                // anything on the ordinary startup path, while a late import can still be
                // upgraded safely.
                let has_late_legacy: bool = conn.query_row(
                    &format!(
                        "SELECT EXISTS(SELECT 1 FROM autopilot_circuits c WHERE {LEGACY_REVIEW_GRAPH_PREDICATE})"
                    ),
                    [],
                    |row| row.get(0),
                )?;
                if !has_late_legacy {
                    return Ok(());
                }
            }
            // A fresh database has no circuits yet. Leave the gate unset so an imported or
            // restored legacy circuit can still trigger the one-time upgrade later.
            let has_circuits: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM autopilot_circuits)",
                [],
                |row| row.get(0),
            )?;
            if !has_circuits {
                return Ok(());
            }

            // Keep the candidate scan in SQL. The old implementation loaded every graph and
            // then issued one active-run query per row, which made startup cost grow with the
            // entire circuit history. The sentinel row preserves the distinction between
            // "nothing legacy remains" and "legacy work is still active" without another scan.
            let circuits: Vec<ReviewContractCandidate> = {
                let mut stmt = conn.prepare(&format!(
                    "WITH legacy AS (
                         SELECT c.id, c.graph_json, c.is_preset
                         FROM autopilot_circuits c
                         WHERE {LEGACY_REVIEW_GRAPH_PREDICATE}
                     ), active AS (
                         SELECT DISTINCT r.circuit_id
                         FROM autopilot_circuit_runs r
                         JOIN legacy ON legacy.id = r.circuit_id
                         WHERE r.state IN ('pending', 'running', 'paused')
                     )
                     SELECT id, graph_json, is_preset, 0 AS deferred
                     FROM legacy
                     WHERE NOT EXISTS (
                         SELECT 1 FROM active WHERE active.circuit_id = legacy.id
                     )
                     UNION ALL
                     SELECT NULL, NULL, NULL, 1 AS deferred
                     WHERE EXISTS (SELECT 1 FROM active)
                     ORDER BY deferred, id"
                ))?;
                let rows = stmt.query_map([], |row| {
                    let id: Option<i64> = row.get(0)?;
                    let graph_json: Option<String> = row.get(1)?;
                    let is_preset: Option<i64> = row.get(2)?;
                    let deferred: i64 = row.get(3)?;
                    Ok((id, graph_json, is_preset, deferred != 0))
                })?;
                rows.collect::<SqlResult<Vec<_>>>()?
            };
            let mut deferred = false;
            let mut retry_required = false;
            for (id, graph_json, is_preset, is_deferred) in circuits {
                let Some(id) = id else {
                    deferred |= is_deferred;
                    continue;
                };
                let graph_json = graph_json.expect("legacy circuit candidate has graph_json");
                let is_preset = is_preset.expect("legacy circuit candidate has is_preset") != 0;
                let mut graph = match crate::circuit::model::CircuitGraph::from_json(&graph_json) {
                    Ok(graph) => graph,
                    Err(error) => {
                        tracing::warn!(
                            "evolve_to: cannot inspect review circuit {}: {}",
                            id,
                            error
                        );
                        retry_required = true;
                        continue;
                    }
                };
                let changed = upgrade_stored_circuit_graph(conn, id, &mut graph, is_preset, false)?;
                if changed {
                    let upgraded_json = graph.to_json().map_err(graph_json_error)?;
                    conn.execute(
                        "UPDATE autopilot_circuits SET graph_json = ?2, updated_at = datetime('now') WHERE id = ?1",
                        params![id, upgraded_json],
                    )?;
                }
            }
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, ?2)",
                params![
                    REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG,
                    if deferred || retry_required {
                        REVIEW_CONTRACT_PROMPT_UPGRADE_DEFERRED
                    } else {
                        REVIEW_CONTRACT_PROMPT_UPGRADE_COMPLETE
                    }
                ],
            )?;
        }
        AlwaysStep::UpgradeIssueReviewFirstTurns | AlwaysStep::UpgradeIssueReviewVerdicts => {
            // v2 also backfills the explicit OpenPr policy on persisted
            // review graphs, so the migration must run once after v1 has
            // already been recorded.
            let flag = match step {
                AlwaysStep::UpgradeIssueReviewVerdicts => ISSUE_REVIEW_VERDICT_UPGRADE_FLAG,
                _ => ISSUE_REVIEW_FIRST_TURN_UPGRADE_FLAG,
            };
            let already_done: bool = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![flag],
                    |row| row.get::<_, i64>(0).map(|count| count > 0),
                )
                .unwrap_or(false);
            if already_done {
                return Ok(());
            }

            let circuits: Vec<(i64, String, bool, bool)> = {
                let mut stmt = conn.prepare(
                    "SELECT c.id, c.graph_json, c.is_preset != 0,
                            EXISTS(SELECT 1 FROM autopilot_circuit_runs r WHERE r.circuit_id = c.id AND r.state IN ('pending', 'running', 'paused'))
                     FROM autopilot_circuits c ORDER BY c.id",
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })?;
                rows.collect::<SqlResult<Vec<_>>>()?
            };
            for (id, graph_json, is_preset, active) in circuits {
                let mut graph = match crate::circuit::model::CircuitGraph::from_json(&graph_json) {
                    Ok(graph) => graph,
                    Err(error) => {
                        tracing::warn!(
                            "evolve_to: cannot inspect circuit {} for first-turn upgrade: {}",
                            id,
                            error
                        );
                        continue;
                    }
                };
                let legacy_shape = graph.has_legacy_issue_review_shape();
                let changed =
                    upgrade_stored_circuit_graph(conn, id, &mut graph, is_preset, active)?;
                let retained_legacy_prompt = graph.node("implementation_prompt").is_some()
                    || graph.node("review_prompt").is_some();
                if legacy_shape && retained_legacy_prompt {
                    tracing::warn!(
                        "evolve_to: circuit {} retains a customized legacy review prompt topology",
                        id
                    );
                }
                if changed {
                    let upgraded_json = graph.to_json().map_err(graph_json_error)?;
                    conn.execute(
                        "UPDATE autopilot_circuits SET graph_json = ?2, updated_at = datetime('now') WHERE id = ?1",
                        params![id, upgraded_json],
                    )?;
                }
            }
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, '1')",
                params![flag],
            )?;
        }
        AlwaysStep::UpgradeReviewPublicationFlow => {
            upgrade_stored_review_graphs(
                conn,
                REVIEW_PUBLICATION_FLOW_UPGRADE_FLAG,
                "the review publication flow",
                |_| Ok(()),
            )?;
        }
        AlwaysStep::UpgradeMergeVerification => {
            upgrade_stored_review_graphs(
                conn,
                MERGE_VERIFICATION_UPGRADE_FLAG,
                "merge verification",
                |_| Ok(()),
            )?;
        }
        AlwaysStep::RepairReviewFeedbackRoute => {
            upgrade_stored_review_graphs(
                conn,
                REVIEW_FEEDBACK_ROUTE_REPAIR_FLAG,
                "the feedback route repair",
                repair_run_snapshot_feedback_routes,
            )?;
        }
        AlwaysStep::DropSupersededSingleColumnIndexes => {
            // Issue #2410 — each index is a leftmost prefix of the composite its
            // reader now seeks. `DROP INDEX IF EXISTS` is fully idempotent, so
            // a fresh database (which never creates them) is a no-op here and a
            // pre-#2410 one loses them on its next launch.
            conn.execute_batch(
                "DROP INDEX IF EXISTS idx_autopilot_runs_mesh;
                 DROP INDEX IF EXISTS idx_warm_worktrees_mesh;",
            )?;
        }
        AlwaysStep::EnsureCircuitRunArtifacts => {
            ensure_circuit_run_artifacts(conn)?;
        }
        AlwaysStep::EnsureAgentNodeUsage => {
            conn.execute_batch(AGENT_NODE_USAGE_DDL)?;
        }
        AlwaysStep::EnsureMeshRoom => {
            conn.execute_batch(crate::db::mesh_room::MESH_ROOM_DDL)?;
            if !column_present(conn, "mesh_room_messages", "action")? {
                conn.execute("ALTER TABLE mesh_room_messages ADD COLUMN action TEXT", [])?;
            }
        }
        AlwaysStep::EnsureRelay => {
            conn.execute_batch(crate::db::relay::RELAY_DDL)?;
            if !column_present(conn, "relay_messages", "issue")? {
                conn.execute("ALTER TABLE relay_messages ADD COLUMN issue TEXT", [])?;
            }
        }
    }
    Ok(())
}

const AGENT_NODE_USAGE_DDL: &str = "
    CREATE TABLE IF NOT EXISTS agent_node_sessions (
        node_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        mesh_id INTEGER NOT NULL,
        provider TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (node_id, session_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_node_usage_sources (
        node_id INTEGER NOT NULL,
        source_path TEXT NOT NULL,
        session_id TEXT NOT NULL,
        scanned_len INTEGER NOT NULL,
        scanned_mtime_ms INTEGER NOT NULL,
        resume_state TEXT,
        model TEXT,
        context_used_tokens INTEGER,
        context_window_tokens INTEGER,
        context_at INTEGER,
        PRIMARY KEY (node_id, source_path)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_node_usage_records (
        node_id INTEGER NOT NULL,
        record_key TEXT NOT NULL,
        mesh_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        subagent INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, record_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_agent_node_usage_records_node_time
        ON agent_node_usage_records (node_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_agent_node_usage_records_time
        ON agent_node_usage_records (occurred_at);
    -- The Token Use rollup asks which sessions a mesh once held, to name the
    -- nodes that were removed since (issue #3142). Without this index that
    -- probe scanned the whole session table.
    CREATE INDEX IF NOT EXISTS idx_agent_node_sessions_mesh
        ON agent_node_sessions (mesh_id);
    CREATE TABLE IF NOT EXISTS agent_node_usage_removed_nodes (
        node_id INTEGER PRIMARY KEY,
        mesh_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        path TEXT NOT NULL,
        env TEXT NOT NULL,
        use_worktree INTEGER NOT NULL,
        worktree_name TEXT,
        worktree_path TEXT,
        project_scope TEXT,
        removed_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    DROP TRIGGER IF EXISTS agent_node_sessions_on_delete;
    CREATE TRIGGER agent_node_sessions_on_delete
        BEFORE DELETE ON agent_nodes
        FOR EACH ROW
        WHEN EXISTS (SELECT 1 FROM agent_node_sessions WHERE node_id = OLD.id)
        BEGIN
            INSERT OR REPLACE INTO agent_node_usage_removed_nodes (node_id, mesh_id, name,
                provider, path, env, use_worktree, worktree_name, worktree_path, project_scope)
            VALUES (OLD.id, OLD.mesh_id, OLD.name,
                COALESCE(CASE WHEN json_valid(OLD.spawn_configuration) THEN NULLIF(json_extract(OLD.spawn_configuration, '$.resolved.harness.harness'), '') END, OLD.provider),
                OLD.path, OLD.env,
                OLD.use_worktree, OLD.worktree_name, OLD.worktree_path, OLD.project_scope);
        END;
    DROP TRIGGER IF EXISTS agent_node_sessions_on_insert;
    CREATE TRIGGER agent_node_sessions_on_insert
        AFTER INSERT ON agent_nodes
        FOR EACH ROW
        WHEN NEW.cli_session_id IS NOT NULL AND NEW.cli_session_id != ''
        BEGIN
            INSERT OR IGNORE INTO agent_node_sessions (node_id, session_id, mesh_id, provider)
            VALUES (NEW.id, NEW.cli_session_id, NEW.mesh_id,
                COALESCE(CASE WHEN json_valid(NEW.spawn_configuration) THEN NULLIF(json_extract(NEW.spawn_configuration, '$.resolved.harness.harness'), '') END, NEW.provider));
        END;
    DROP TRIGGER IF EXISTS agent_node_sessions_on_update;
    CREATE TRIGGER agent_node_sessions_on_update
        AFTER UPDATE OF cli_session_id ON agent_nodes
        FOR EACH ROW
        WHEN NEW.cli_session_id IS NOT NULL AND NEW.cli_session_id != ''
        BEGIN
            INSERT OR IGNORE INTO agent_node_sessions (node_id, session_id, mesh_id, provider)
            VALUES (NEW.id, NEW.cli_session_id, NEW.mesh_id,
                COALESCE(CASE WHEN json_valid(NEW.spawn_configuration) THEN NULLIF(json_extract(NEW.spawn_configuration, '$.resolved.harness.harness'), '') END, NEW.provider));
        END;
    INSERT OR IGNORE INTO agent_node_sessions (node_id, session_id, mesh_id, provider)
        SELECT id, cli_session_id, mesh_id,
            COALESCE(CASE WHEN json_valid(agent_nodes.spawn_configuration) THEN NULLIF(json_extract(agent_nodes.spawn_configuration, '$.resolved.harness.harness'), '') END, agent_nodes.provider)
        FROM agent_nodes
        WHERE cli_session_id IS NOT NULL AND cli_session_id != '';
";

/// The `app_settings` flag that records the one-time bulky-context backfill
/// (issue #2601). The table creation is idempotent and runs on every launch;
/// the backfill is not, because it parses every run's context.
pub(crate) const ARTIFACT_BACKFILL_FLAG: &str = "circuit_run_artifacts_backfill_v1";

/// Create the `circuit_run_artifacts` side table and move the bulky half of
/// every existing run's context into it (issue #2601).
///
/// The backfill runs once per database: it is guarded by an `app_settings`
/// flag written only after the rows have moved, so a crash mid-backfill
/// leaves the work repeatable. Each run is migrated on its own — the bulky
/// values are inserted first and the column is rewritten afterwards, so an
/// interrupted backfill never loses a value.
fn ensure_circuit_run_artifacts(conn: &Connection) -> SqlResult<()> {
    crate::db::circuit::context_store::ensure_table(conn)?;
    if !table_present(conn, "autopilot_circuit_runs")? {
        return Ok(());
    }
    let already_done: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM app_settings WHERE key = ?1",
        params![ARTIFACT_BACKFILL_FLAG],
        |row| row.get(0),
    )?;
    if already_done {
        return Ok(());
    }
    let runs: Vec<(i64, String)> = {
        let mut stmt =
            conn.prepare("SELECT id, context_json FROM autopilot_circuit_runs ORDER BY id")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<SqlResult<Vec<_>>>()?
    };
    let mut migrated = 0usize;
    for (run_id, context_json) in runs {
        // The seam owns which values move and where they go; a run with
        // nothing to move keeps the column it has.
        let Some(column_json) =
            crate::db::circuit::context_store::adopt_split_storage(conn, run_id, &context_json)?
        else {
            continue;
        };
        conn.execute(
            "UPDATE autopilot_circuit_runs SET context_json = ?2 WHERE id = ?1",
            params![run_id, column_json],
        )?;
        migrated += 1;
    }
    if migrated > 0 {
        tracing::info!(
            "evolve_to: moved the bulky context of {} run(s) into circuit_run_artifacts",
            migrated
        );
    }
    conn.execute(
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, '1')",
        params![ARTIFACT_BACKFILL_FLAG],
    )?;
    Ok(())
}

/// The body the review-topology migrations share: skip while `flag` is
/// recorded, upgrade each stored circuit graph (pinning run snapshots on the
/// way), run `after_circuits`, and only then write the flag — a crash before the
/// flag lands must leave the work repeatable. `purpose` names the migration in
/// the warning logged for a row whose graph cannot be parsed.
fn upgrade_stored_review_graphs(
    conn: &Connection,
    flag: &str,
    purpose: &str,
    after_circuits: impl FnOnce(&Connection) -> SqlResult<()>,
) -> SqlResult<()> {
    if !table_present(conn, "autopilot_circuits")?
        || !table_present(conn, "autopilot_circuit_runs")?
        || !table_present(conn, "circuit_run_snapshots")?
    {
        return Ok(());
    }
    let already_done: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM app_settings WHERE key = ?1",
        params![flag],
        |row| row.get(0),
    )?;
    if already_done {
        return Ok(());
    }
    let circuits: Vec<(i64, String, bool, bool)> = {
        let mut stmt = conn.prepare(
            "SELECT c.id, c.graph_json, c.is_preset != 0,
                    EXISTS(SELECT 1 FROM autopilot_circuit_runs r WHERE r.circuit_id = c.id AND r.state IN ('pending', 'running', 'paused'))
             FROM autopilot_circuits c ORDER BY c.id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?;
        rows.collect::<SqlResult<Vec<_>>>()?
    };
    for (id, graph_json, is_preset, active) in circuits {
        let mut graph = match crate::circuit::model::CircuitGraph::from_json(&graph_json) {
            Ok(graph) => graph,
            Err(error) => {
                tracing::warn!(
                    "evolve_to: cannot inspect circuit {} for {}: {}",
                    id,
                    purpose,
                    error
                );
                continue;
            }
        };
        if !upgrade_stored_circuit_graph(conn, id, &mut graph, is_preset, active)? {
            continue;
        }
        conn.execute(
            "UPDATE autopilot_circuits SET graph_json = ?2, updated_at = datetime('now') WHERE id = ?1",
            params![id, graph.to_json().map_err(graph_json_error)?],
        )?;
    }
    after_circuits(conn)?;
    conn.execute(
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, '1')",
        params![flag],
    )?;
    Ok(())
}

/// A run that can still reach its review step would fail the same way on its
/// pinned graph. Only the dead route is removed there: the topology a run
/// started with is not upgraded under it.
fn repair_run_snapshot_feedback_routes(conn: &Connection) -> SqlResult<()> {
    let snapshots: Vec<(i64, String)> = {
        let mut stmt = conn.prepare(
            "SELECT s.run_id, s.graph_json FROM circuit_run_snapshots s
             JOIN autopilot_circuit_runs r ON r.id = s.run_id
             WHERE r.state != 'completed' ORDER BY s.run_id",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<SqlResult<Vec<_>>>()?
    };
    for (run_id, graph_json) in snapshots {
        let mut graph = match crate::circuit::model::CircuitGraph::from_json(&graph_json) {
            Ok(graph) => graph,
            Err(error) => {
                tracing::warn!(
                    "evolve_to: cannot inspect run {} snapshot for the feedback route repair: {}",
                    run_id,
                    error
                );
                continue;
            }
        };
        if !crate::circuit::stored_graph::upgrade(
            &mut graph,
            crate::circuit::stored_graph::UpgradeTarget::RunSnapshot,
        ) {
            continue;
        }
        conn.execute(
            "UPDATE circuit_run_snapshots SET graph_json = ?2 WHERE run_id = ?1",
            params![run_id, graph.to_json().map_err(graph_json_error)?],
        )?;
    }
    Ok(())
}

/// `CircuitGraph` reports its encode failure as a message; rusqlite needs it
/// as a conversion failure carrying that message.
fn graph_json_error(error: String) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        error,
    )))
}

/// Resolve storage ownership once; graph upgrade ordering stays in the domain.
fn upgrade_stored_circuit_graph(
    conn: &Connection,
    id: i64,
    graph: &mut crate::circuit::model::CircuitGraph,
    is_preset: bool,
    active: bool,
) -> SqlResult<bool> {
    use crate::circuit::stored_graph::{upgrade, UpgradeTarget};
    let target = if active {
        UpgradeTarget::ActiveBlueprint { is_preset }
    } else if is_preset {
        UpgradeTarget::Preset
    } else {
        UpgradeTarget::Blueprint
    };
    let mut run_graph = graph.clone();
    let changed = upgrade(graph, target);
    if changed && table_present(conn, "circuit_run_snapshots")? {
        // Earlier migrations normalized unpinned runs before the publication
        // upgrade captured them. Keep that boundary without adopting new topology.
        upgrade(&mut run_graph, UpgradeTarget::UnpinnedRun { active });
        let run_json = run_graph.to_json().map_err(graph_json_error)?;
        conn.execute(
            "INSERT OR IGNORE INTO circuit_run_snapshots (run_id, graph_json, behavior_revision)
             SELECT id, ?2, 1 FROM autopilot_circuit_runs WHERE circuit_id = ?1",
            params![id, run_json],
        )?;
    }
    Ok(changed)
}

fn column_present(conn: &Connection, table: &str, column: &str) -> SqlResult<bool> {
    conn.query_row(
        "SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name=?2",
        rusqlite::params![table, column],
        |row| row.get(0),
    )
}

/// Extract the first target table from a backfill SQL statement.
/// Heuristic: walk the SQL looking for the first `FROM <name>` /
/// `INTO <name>` / `UPDATE <name>` / `TABLE <name>` token (case-
/// insensitive) and return the identifier. Returns `None` for SQL
/// that doesn't target a single table — the caller falls through
/// and runs the backfill unconditionally.
///
/// Every entry in [`ONE_SHOT_BACKFILLS`] targets exactly one table
/// (the v24 backfill is `UPDATE meshes ...`), so this heuristic is
/// sufficient for the current registry. A future multi-table
/// backfill can opt out by structuring its SQL so the heuristic
/// returns `None`.
fn backfill_target_table(sql: &str) -> Option<&str> {
    // Cheap tokeniser: scan whitespace-separated words, ignoring
    // string literals (none in our SQL, but cheap defence) and
    // comments (none either). The candidate keyword is the token
    // BEFORE the identifier.
    let keywords = ["FROM", "INTO", "UPDATE", "TABLE"];
    let mut tokens = sql.split_whitespace().peekable();
    let mut prev: Option<&str> = None;
    while let Some(tok) = tokens.next() {
        // Strip leading punctuation like `(` or `,` from the token
        // (the SQL can have `INSERT INTO foo (...)` etc.).
        let bare = tok.trim_start_matches(|c: char| !c.is_alphanumeric() && c != '_');
        let upper = bare.to_ascii_uppercase();
        if keywords.contains(&upper.as_str()) {
            // Next token is the table identifier (possibly
            // backtick-quoted, which we strip).
            if let Some(next) = tokens.next() {
                let cleaned = next
                    .trim_start_matches('`')
                    .trim_end_matches(|c: char| !c.is_alphanumeric() && c != '_');
                if !cleaned.is_empty() {
                    return Some(cleaned);
                }
            }
        }
        prev = Some(tok);
    }
    let _ = prev;
    None
}

fn table_present(conn: &Connection, table: &str) -> SqlResult<bool> {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
        [table],
        |row| row.get::<_, i64>(0).map(|c| c > 0),
    )
}

// The read projection: MESH_COLUMNS built from the registry.

/// The mesh-only subset of [`all_column_specs`], preserving iteration
/// order (which pins the `map_mesh_row` positional reads — see
/// `db/mod.rs`'s `map_mesh_row` doc).
///
/// Filters at first call, then caches in a `OnceLock` so the cost is
/// paid once per process. The cache is process-lifetime, not
/// connection-lifetime — the registry is a `&'static` slice and
/// never changes at runtime.
pub(crate) fn mesh_column_specs() -> &'static [ColumnSpec] {
    use std::sync::OnceLock;
    static CACHE: OnceLock<Vec<ColumnSpec>> = OnceLock::new();
    let cached = CACHE.get_or_init(|| {
        all_column_specs()
            .iter()
            .copied()
            .filter(|c| c.table == "meshes")
            .collect()
    });
    // Leaks the filtered Vec into a `&'static [ColumnSpec]`. The leak
    // is bounded (one Vec, process-lifetime, ~30 entries) and matches
    // the `lazy_static!` pattern. The Vec lives for the lifetime of
    // the process (OnceLock never drops its contents), so the &[T]
    // slice is valid forever.
    Box::leak(cached.clone().into_boxed_slice())
}

/// The `MESH_COLUMNS` read projection, built from the registry's
/// `read_default`. Replaces the pre-#249 hand-written
/// `const MESH_COLUMNS: &str = "id, name, ..., COALESCE(pre_spawn_pool_size, 0), ..."`.
///
/// The string is cached in a `OnceLock` so the projection is built
/// once per process — the cost is a `format!` loop over ~30 entries,
/// which is microseconds and well below the per-query overhead
/// `db::prepare` already pays.
pub(crate) fn mesh_columns_projection() -> &'static str {
    use std::sync::OnceLock;
    static CACHE: OnceLock<String> = OnceLock::new();
    CACHE.get_or_init(|| {
        let cols: Vec<String> = mesh_column_specs()
            .iter()
            .map(|c| match c.read_default {
                ReadDefault::Nullable => c.column.to_string(),
                ReadDefault::CoalesceInt(n) => format!("COALESCE({}, {})", c.column, n),
                ReadDefault::CoalesceText(s) => format!("COALESCE({}, '{}')", c.column, s),
            })
            .collect();
        cols.join(", ")
    })
}

#[cfg(test)]
mod tests {
    //! Regression pins for the registry itself. The interesting
    //! invariants are:
    //!
    //! - the registry's iteration order matches the projection order
    //!   (`map_mesh_row` reads positional columns in that exact order,
    //!   and a reorder would silently desync every read),
    //! - every column appears exactly once (a duplicate would error
    //!   on the second `ALTER TABLE ... ADD COLUMN` at runtime,
    //!   but only on a real upgrade — the unit-test path that uses
    //!   fresh in-memory connections would never hit it),
    //! - the schema version never decreases (the registry is
    //!   append-only; a regression pin for accidental version renumber).

    use super::*;
    use std::collections::{HashMap, HashSet};

    /// Schema versions monotonically non-decreasing across the slice.
    /// Per the registry doc, append-only is the safe edit shape — a
    /// reorder that pushed a v25 entry before a v22 entry would ALTER
    /// the columns in the wrong order on an upgrade.
    #[test]
    fn schema_versions_are_non_decreasing_within_each_table() {
        let mut last: HashMap<&'static str, u32> = HashMap::new();
        for col in all_column_specs() {
            let prev = last.get(col.table).copied().unwrap_or(0);
            assert!(
                col.version >= prev,
                "column {}.{} has version {} but a later-table column had version {} \
                 (registry iteration order must be non-decreasing within each table)",
                col.table,
                col.column,
                col.version,
                prev
            );
            last.insert(col.table, col.version);
        }
    }

    /// Every column appears exactly once. A duplicate would let the
    /// second `ALTER TABLE ... ADD COLUMN` error out at runtime
    /// (SqliteError: duplicate column), but only on a real upgrade —
    /// the unit-test path that uses fresh in-memory connections would
    /// never hit it.
    #[test]
    fn column_specs_are_unique_per_table() {
        let mut seen: HashSet<(&'static str, &'static str)> = HashSet::new();
        for col in all_column_specs() {
            assert!(
                seen.insert((col.table, col.column)),
                "duplicate column entry: {}.{}",
                col.table,
                col.column
            );
        }
    }

    /// The mesh subset must be non-empty (the projection would render
    /// as an empty `SELECT , , FROM meshes` if the registry ever
    /// regressed to a state with no mesh entries — `db::init` would
    /// then construct a broken Mesh for every row).
    #[test]
    fn mesh_column_specs_subset_is_non_empty() {
        assert!(
            !mesh_column_specs().is_empty(),
            "mesh_column_specs must contain at least the base-table columns"
        );
    }

    /// The projection is non-empty (the SELECT would error with
    /// `no columns` if it were ever empty).
    #[test]
    fn mesh_columns_projection_is_non_empty() {
        assert!(
            !mesh_columns_projection().is_empty(),
            "mesh_columns_projection must render at least one column"
        );
    }

    /// Every `meshes` column has a `read_default` that is one of the
    /// three variants — guard against a future contributor adding a
    /// 4th variant and forgetting to update the projection mapper.
    /// Uses `std::mem::discriminant` so the test compiles even if a
    /// new variant is added (the assertion catches the miss at
    /// runtime).
    #[test]
    fn mesh_read_default_variants_are_exhaustively_handled() {
        use std::mem::discriminant;
        let null = discriminant(&ReadDefault::Nullable);
        let int = discriminant(&ReadDefault::CoalesceInt(0));
        let text = discriminant(&ReadDefault::CoalesceText(""));
        for col in mesh_column_specs() {
            let d = discriminant(&col.read_default);
            assert!(
                d == null || d == int || d == text,
                "{}.{} has a ReadDefault variant the projection mapper doesn't handle",
                col.table,
                col.column
            );
        }
    }

    /// v36 — Defense-in-depth range constraint on `meshes.circuit_run_capacity`.
    /// A per-test database (#2048) replaces the module-scope serial mutex this
    /// needed for the process-global writer connection. The test uses a unique
    /// mesh name (`p_unique`) to avoid collisions with other tests' rows; the
    /// trigger fires on raw INSERT/UPDATE so the test doesn't need any
    /// production DB calls.
    #[test]
    fn circuit_run_capacity_trigger_blocks_out_of_range_writes() {
        let _db = crate::db::test_support::isolated();

        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let ok_name = format!("ok-{unique}");
        let bad_zero = format!("bad-zero-{unique}");
        let bad_over = format!("bad-over-{unique}");

        let conn = crate::db::write_conn();
        // In-range INSERT must succeed.
        conn.execute(
            "INSERT INTO meshes (name, path, circuit_run_capacity) VALUES (?1, ?2, ?3)",
            rusqlite::params![&ok_name, format!("/tmp/{ok_name}"), 4i32],
        )
        .expect("in-range insert must succeed");
        let stored: i32 = conn
            .query_row(
                "SELECT circuit_run_capacity FROM meshes WHERE name = ?1",
                [&ok_name],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, 4);

        // Out-of-range INSERT must fail with the trigger's message.
        let err = conn
            .execute(
                "INSERT INTO meshes (name, path, circuit_run_capacity) VALUES (?1, ?2, ?3)",
                rusqlite::params![&bad_zero, format!("/tmp/{bad_zero}"), 0i32],
            )
            .unwrap_err();
        assert!(
            format!("{err}").contains("circuit_run_capacity must be in 1..=8"),
            "unexpected trigger error: {err}"
        );

        let err = conn
            .execute(
                "INSERT INTO meshes (name, path, circuit_run_capacity) VALUES (?1, ?2, ?3)",
                rusqlite::params![&bad_over, format!("/tmp/{bad_over}"), 9i32],
            )
            .unwrap_err();
        assert!(
            format!("{err}").contains("circuit_run_capacity must be in 1..=8"),
            "unexpected trigger error: {err}"
        );

        // UPDATE outside the range must also fail.
        let err = conn
            .execute(
                "UPDATE meshes SET circuit_run_capacity = ?2 WHERE name = ?1",
                rusqlite::params![&ok_name, -1i32],
            )
            .unwrap_err();
        assert!(
            format!("{err}").contains("circuit_run_capacity must be in 1..=8"),
            "update trigger must fire; got: {err}"
        );

        // In-range UPDATE must succeed.
        conn.execute(
            "UPDATE meshes SET circuit_run_capacity = ?2 WHERE name = ?1",
            rusqlite::params![&ok_name, 8i32],
        )
        .expect("in-range update must succeed");
    }

    /// v48 — `autopilot_circuit_runs.attention_dismissed_at`.
    ///
    /// A test that builds a database fresh proves nothing about this column:
    /// every fresh database is created straight at the current version, so the
    /// column is present whether or not the registry knows about it. This
    /// exercises the path an existing install actually takes — the column is
    /// missing, as it is on any database that stopped at v47, and the runner has
    /// to notice and re-add it.
    ///
    /// `evolve_to` re-walks the whole registry rather than only the entries above
    /// the requested version (that is what the always-run safety net is for), so
    /// the fixture simulates the old schema by dropping the column instead of
    /// trying to stop the runner early.
    ///
    /// The assertion is that the column comes back AND reads NULL for a
    /// pre-existing row. A migration that backfilled a non-NULL default would
    /// mark every historical run as already acknowledged and hide real attention.
    #[test]
    fn v48_restores_a_missing_attention_dismissal_column_as_null() {
        let _db = crate::db::test_support::isolated();
        let conn = crate::db::write_conn();

        // The runs table references a real mesh row.
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let mesh_name = format!("v48-{unique}");
        conn.execute(
            "INSERT INTO meshes (name, path) VALUES (?1, ?2)",
            rusqlite::params![&mesh_name, format!("/tmp/{mesh_name}")],
        )
        .expect("the fixture mesh");
        let mesh_id = conn
            .query_row(
                "SELECT id FROM meshes WHERE name = ?1",
                [&mesh_name],
                |row| row.get::<_, i64>(0),
            )
            .unwrap();
        conn.execute(
            "INSERT INTO autopilot_circuits (mesh_id, name, description, graph_json, enabled, created_at, updated_at)
             VALUES (?1, 'v47 circuit', '', '{}', 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00')",
            [mesh_id],
        )
        .expect("the runs table's parent must exist");
        conn.execute(
            "INSERT INTO autopilot_circuit_runs
                 (circuit_id, mesh_id, trigger_identity, state, context_json, source_agent_node_id, created_at, updated_at)
             SELECT id, ?1, 'issue:1:agent', 'failed', '{}', NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00'
             FROM autopilot_circuits WHERE mesh_id = ?1",
            [mesh_id],
        )
        .expect("a pre-existing run must survive");

        // Stand the database back up at v47: the column does not exist yet.
        conn.execute(
            "ALTER TABLE autopilot_circuit_runs DROP COLUMN attention_dismissed_at",
            [],
        )
        .expect("simulating a v47 database requires dropping the column");

        // An upgrade re-runs the runner, which must notice and re-add it.
        evolve_to(SCHEMA_VERSION, &conn).expect("the runner must restore the column");

        let stored: Option<i64> = conn
            .query_row(
                "SELECT attention_dismissed_at FROM autopilot_circuit_runs WHERE trigger_identity = 'issue:1:agent'",
                [],
                |row| row.get(0),
            )
            .expect("the upgraded database must expose the column");
        assert_eq!(
            stored, None,
            "existing runs must read as outstanding after the upgrade, not pre-acknowledged"
        );
    }
}
